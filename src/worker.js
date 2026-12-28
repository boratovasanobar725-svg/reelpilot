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
      // Uploaded files first, so a slow link job never keeps a user waiting.
      const next = db.prepare("SELECT id FROM jobs WHERE status = 'queued' ORDER BY CASE WHEN source_url LIKE 'local:%' THEN 0 ELSE 1 END, id ASC LIMIT 1").get();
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

export function recoverInterruptedJobs() {
  const rows = db.prepare("SELECT id, output_file, step FROM jobs WHERE status = 'running'").all();
  for (const row of rows) {
    const publishFailed = Boolean(row.output_file);
    updateJob(row.id, {
      status: 'failed',
      step: publishFailed ? 'publish_failed' : 'failed',
      error: publishFailed
        ? 'The server restarted while publishing. The video is safe. Press Retry to publish it again.'
        : 'The server restarted during this run. Press Retry to start again.',
    });
    addLog(row.id, 'warn', 'Run interrupted by a server restart.');
  }
  if (rows.length) console.log(`[recovery] Marked ${rows.length} interrupted job(s) as failed.`);
}
