import fs from 'node:fs';
import { db, addLog, getJob, updateJob } from './db.js';
import { runJob } from './pipeline/runner.js';

let working = false;
let rerunRequested = false;
let currentJobId = null;

export function kickWorker() {
  setImmediate(() => {
    processQueue().catch((error) => console.error('[worker]', error));
  });
}

async function processQueue() {
  if (working) {
    rerunRequested = true;
    return;
  }
  working = true;
  try {
    do {
      rerunRequested = false;
      // Uploaded files first, then Reels that wait to be published, then new production.
      const next = db.prepare("SELECT id FROM jobs WHERE status = 'queued' ORDER BY CASE WHEN source_url LIKE 'local:%' THEN 0 WHEN output_file IS NOT NULL THEN 1 ELSE 2 END, id ASC LIMIT 1").get();
      if (!next) break;
      currentJobId = next.id;
      try {
        await runJob(next.id);
      } catch (error) {
        console.error('[worker] job crash', error);
        const job = getJob(next.id);
        if (job && job.status === 'running') {
          updateJob(next.id, { status: 'failed', step: 'failed', error: String(error.message || error) });
          addLog(next.id, 'error', String(error.message || error));
        }
      } finally {
        currentJobId = null;
      }
    } while (rerunRequested || db.prepare("SELECT 1 AS x FROM jobs WHERE status = 'queued' LIMIT 1").get());
  } finally {
    working = false;
    currentJobId = null;
  }
}

export function workerState() {
  return { working, currentJobId };
}

// Called at startup on a host without a disk. The state comes from the last cloud backup.
export function recoverInterruptedJobs() {
  const rows = db.prepare("SELECT id, output_file, step, source_url, restarts, publish_started_at FROM jobs WHERE status = 'running'").all();
  for (const row of rows) {
    if (row.output_file) {
      // The Reel is finished and safe. Only the publish step was cut off.
      // If the upload had already started, the Reel may be live on Instagram.
      const mayBeLive = Boolean(row.publish_started_at);
      updateJob(row.id, {
        status: 'failed',
        step: 'publish_failed',
        publish_uncertain: mayBeLive ? 1 : 0,
        error: mayBeLive
          ? 'The server restarted while publishing. The Reel may already be on Instagram. Check Instagram first, then press Retry publish only if the Reel is missing.'
          : 'The server restarted while publishing. The video is safe. Press Retry to publish it again.',
      });
      addLog(row.id, 'warn', 'Run interrupted by a server restart.');
      continue;
    }
    const isLocal = String(row.source_url || '').startsWith('local:');
    if (isLocal && !fs.existsSync(String(row.source_url).slice('local:'.length))) {
      updateJob(row.id, {
        status: 'failed',
        step: 'failed',
        error: 'The upload was lost when the server restarted. Upload the video again.',
      });
      addLog(row.id, 'error', 'Uploaded video file is missing after a server restart.');
      continue;
    }
    if (Number(row.restarts || 0) < 1) {
      // Put the job back in the queue once, so the user does not have to press Retry.
      updateJob(row.id, { status: 'queued', step: 'queued', progress: 0, error: null, restarts: Number(row.restarts || 0) + 1 });
      addLog(row.id, 'warn', 'The server restarted during this run. The run was queued again automatically.');
    } else {
      updateJob(row.id, {
        status: 'failed',
        step: 'failed',
        error: 'The server restarted twice during this run. Press Retry to start again.',
      });
      addLog(row.id, 'warn', 'Run interrupted by a server restart.');
    }
  }

  // A queued upload cannot run after a restart, because uploads are not kept in cloud backup.
  const queued = db.prepare("SELECT id, source_url FROM jobs WHERE status = 'queued' AND source_url LIKE 'local:%'").all();
  for (const row of queued) {
    const file = String(row.source_url).slice('local:'.length);
    if (fs.existsSync(file)) continue;
    updateJob(row.id, {
      status: 'failed',
      step: 'failed',
      error: 'The upload was lost when the server restarted. Upload the video again.',
    });
    addLog(row.id, 'error', 'Uploaded video file is missing after a server restart.');
  }

  if (rows.length) console.log(`[recovery] Handled ${rows.length} interrupted job(s).`);
}
