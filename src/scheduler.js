import cron from 'node-cron';
import { addLog, createJob, db, getJob, updateJob } from './db.js';
import { getConfig, takeNextSourceLink } from './settings.js';
import { localDateKey, localTimeKey } from './time.js';
import { kickWorker } from './worker.js';

let tasks = [];
let watchdog = null;
let productionTimer = null;
let productionKickoff = null;
let tickInProgress = false;

function countActiveJobsToday(dateKey, timezone) {
  const since = new Date(Date.now() - 2 * 86400000).toISOString();
  const rows = db.prepare("SELECT created_at, status FROM jobs WHERE type = 'scheduled' AND created_at >= ?").all(since);
  return rows.filter((row) => {
    if (row.status === 'failed') return false;
    const created = new Date(row.created_at);
    return !Number.isNaN(created.getTime()) && localDateKey(created, timezone) === dateKey;
  }).length;
}

function countPublishedToday(dateKey, timezone) {
  const rows = db.prepare("SELECT published_at FROM jobs WHERE status = 'published'").all();
  return rows.filter((row) => {
    if (!row.published_at) return false;
    const published = new Date(row.published_at);
    return !Number.isNaN(published.getTime()) && localDateKey(published, timezone) === dateKey;
  }).length;
}

export function createSlotJob(time) {
  const config = getConfig();
  if (!config.scheduleEnabled) return;
  const now = new Date();
  const timezone = config.timezone || 'UTC';
  const dateKey = localDateKey(now, timezone);
  const slotKey = `${dateKey}|${time}`;
  const existing = db.prepare('SELECT id FROM jobs WHERE slot_key = ?').get(slotKey);
  if (existing) return;
  const dailyLimit = Math.min(8, Math.max(1, Math.round(Number(config.dailyPostCount) || 2)));
  if (countActiveJobsToday(dateKey, timezone) >= dailyLimit) {
    addLog(null, 'info', `Slot ${time} (${timezone}) skipped: the daily limit of ${dailyLimit} video${dailyLimit === 1 ? '' : 's'} is already reached.`);
    return;
  }
  const sourceUrl = takeNextSourceLink();
  try {
    const job = createJob({
      type: 'scheduled',
      slotKey,
      publish: Boolean(config.autoPublish),
      sourceUrl,
    });
    addLog(job.id, 'info', `Scheduled slot ${time} (${timezone}) queued.`);
    addLog(job.id, 'info', sourceUrl ? 'Using the next link from your video links list.' : 'Your video links list is empty. Searching for a video automatically.');
    kickWorker();
  } catch (error) {
    if (!/UNIQUE/i.test(String(error.message))) console.error('[scheduler]', error);
  }
}

// Continuous production: render one Reel every N minutes, up to the daily limit.
// These jobs render to "ready" only; publishing happens at the post times below.
export function createProductionJob() {
  const config = getConfig();
  if (!config.scheduleEnabled || !config.continuousProduction) return;
  const now = new Date();
  const timezone = config.timezone || 'UTC';
  const dateKey = localDateKey(now, timezone);
  const dailyLimit = Math.min(8, Math.max(1, Math.round(Number(config.dailyPostCount) || 2)));
  if (countActiveJobsToday(dateKey, timezone) >= dailyLimit) {
    return;
  }
  const slotKey = `${dateKey}|auto-${now.getTime()}`;
  const sourceUrl = takeNextSourceLink();
  try {
    const job = createJob({
      type: 'scheduled',
      slotKey,
      publish: false,
      sourceUrl,
    });
    addLog(job.id, 'info', `Continuous production queued (${localTimeKey(now, timezone)}).`);
    addLog(job.id, 'info', sourceUrl ? 'Using the next link from your video links list.' : 'Your video links list is empty. Searching for a video automatically.');
    kickWorker();
  } catch (error) {
    if (!/UNIQUE/i.test(String(error.message))) console.error('[scheduler]', error);
  }
}

// At a post time, publish one ready Reel (if the daily publish cap allows).
export function publishNextReadyJob() {
  const config = getConfig();
  if (!config.scheduleEnabled || !config.autoPublish) return;
  const now = new Date();
  const timezone = config.timezone || 'UTC';
  const dateKey = localDateKey(now, timezone);
  const dailyLimit = Math.min(8, Math.max(1, Math.round(Number(config.dailyPostCount) || 2)));
  if (countPublishedToday(dateKey, timezone) >= dailyLimit) {
    addLog(null, 'info', `Post time ${localTimeKey(now, timezone)}: daily publish limit of ${dailyLimit} reached.`);
    return;
  }
  const row = db.prepare("SELECT id FROM jobs WHERE status = 'ready' AND output_file IS NOT NULL ORDER BY id ASC LIMIT 1").get();
  if (!row) {
    addLog(null, 'info', `Post time ${localTimeKey(now, timezone)}: no ready Reel to publish.`);
    return;
  }
  updateJob(row.id, { status: 'queued', step: 'publish_queued', progress: 90, error: null, publish_requested: 1 });
  addLog(row.id, 'info', 'Publish queued from the post schedule.');
  kickWorker();
}

function tick() {
  if (tickInProgress) return;
  tickInProgress = true;
  try {
    const config = getConfig();
    if (!config.scheduleEnabled || config.continuousProduction) return;
    const currentTime = localTimeKey(new Date(), config.timezone || 'UTC');
    if (Array.isArray(config.scheduleTimes) && config.scheduleTimes.includes(currentTime)) {
      createSlotJob(currentTime);
    }
  } catch (error) {
    console.error('[scheduler] tick failed', error);
  } finally {
    tickInProgress = false;
  }
}

function stopAll() {
  for (const task of tasks) {
    try {
      task.stop();
      if (typeof task.destroy === 'function') task.destroy();
    } catch {
      // Ignore task teardown errors.
    }
  }
  tasks = [];
  if (watchdog) clearInterval(watchdog);
  watchdog = null;
  if (productionTimer) clearInterval(productionTimer);
  productionTimer = null;
  if (productionKickoff) clearTimeout(productionKickoff);
  productionKickoff = null;
}

export function reschedule() {
  stopAll();
  const config = getConfig();
  if (!config.scheduleEnabled) return;

  if (config.continuousProduction) {
    const minutes = Math.min(120, Math.max(5, Number(config.productionIntervalMinutes) || 15));
    productionKickoff = setTimeout(createProductionJob, 30000);
    productionTimer = setInterval(createProductionJob, minutes * 60 * 1000);
    productionTimer.unref?.();

    // Publishing happens at the configured post times, one ready Reel at a time.
    const timezone = config.timezone || 'UTC';
    for (const time of config.scheduleTimes || []) {
      const [hour, minute] = time.split(':').map(Number);
      if (!Number.isFinite(hour) || !Number.isFinite(minute)) continue;
      try {
        const task = cron.schedule(`${minute} ${hour} * * *`, () => publishNextReadyJob(), { timezone });
        tasks.push(task);
      } catch (error) {
        console.error(`[scheduler] could not schedule publish ${time}:`, error.message);
      }
    }
    return;
  }

  const timezone = config.timezone || 'UTC';
  for (const time of config.scheduleTimes || []) {
    const [hour, minute] = time.split(':').map(Number);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) continue;
    try {
      const task = cron.schedule(`${minute} ${hour} * * *`, () => createSlotJob(time), { timezone });
      tasks.push(task);
    } catch (error) {
      console.error(`[scheduler] could not schedule ${time}:`, error.message);
    }
  }
  tick();
  watchdog = setInterval(tick, 20000);
  watchdog.unref?.();
}

export function startScheduler() {
  reschedule();
}

export function stopScheduler() {
  stopAll();
}

export function scheduledTaskCount() {
  if (productionTimer) return tasks.length + 1;
  return tasks.length;
}