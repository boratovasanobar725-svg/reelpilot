import cron from 'node-cron';
import { addLog, createJob, db, getJob, listLibraryVideos, updateJob } from './db.js';
import { configReadiness, getConfig, takeNextSourceLink } from './settings.js';
import { localDateKey, localTimeKey } from './time.js';
import { kickWorker } from './worker.js';

// Instagram allows about 50 API-published posts in 24 hours. Stay below that.
const PUBLISH_DAILY_CAP = 50;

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

// Videos per day: the user setting, never above the Instagram cap.
function dailyPublishLimit(config) {
  return Math.min(PUBLISH_DAILY_CAP, Math.max(1, Math.round(Number(config.dailyPostCount) || 2)));
}

// Only Reels made by automation belong to the reserve. Manual previews stay private.
const RESERVE_FILTER = "status = 'ready' AND output_file IS NOT NULL AND (slot_key LIKE '%|auto-%' OR slot_key LIKE 'reserve-%')";

// The reserve is the number of finished Reels that wait for publishing.
export function countReadyReserve() {
  return Number(db.prepare(`SELECT COUNT(*) AS count FROM jobs WHERE ${RESERVE_FILTER}`).get().count) || 0;
}

function countActiveProduction() {
  return Number(db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE type = 'scheduled' AND status IN ('queued', 'running') AND publish_requested = 0").get().count) || 0;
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
  const dateOfSlot = `${dateKey}|pub-${time}`;
  if (db.prepare('SELECT id FROM jobs WHERE publish_slot = ?').get(dateOfSlot)) return;
  const dailyLimit = dailyPublishLimit(config);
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

// Reserve mode: keep the reserve full. Make a new Reel only when the reserve
// is below the target and no other production job is already waiting or running.
export function createProductionJob() {
  const config = getConfig();
  if (!config.scheduleEnabled || !config.continuousProduction) return;
  const target = Math.max(1, Math.min(100, Math.round(Number(config.reserveTarget) || 30)));
  const ready = countReadyReserve();
  if (ready >= target) return;
  if (countActiveProduction() > 0) return;
  // No source at all: do not create a job that can only fail.
  const hasSource = Boolean(String(config.sourceLinks || '').trim())
    || Boolean(String(config.telegramChannels || '').trim())
    || listLibraryVideos().some((v) => v.status === 'waiting');
  if (!hasSource) {
    addLog(null, 'info', 'Reserve refill skipped: the video base is empty and no other source is set. Upload a long MP4 video in the video base.');
    return;
  }
  const now = new Date();
  const timezone = config.timezone || 'UTC';
  const need = target - ready;
  // One job gives up to 3 Reels. Do not make far more than the reserve needs.
  const slotKey = `${localDateKey(now, timezone)}|auto-${now.getTime()}`;
  const sourceUrl = takeNextSourceLink();
  try {
    const job = createJob({
      type: 'scheduled',
      slotKey,
      publish: false,
      sourceUrl,
    });
    addLog(job.id, 'info', `Reserve refill queued (${localTimeKey(now, timezone)}): ${ready}/${target} ready, ${need} needed.`);
    addLog(job.id, 'info', sourceUrl ? 'Using the next link from your video links list.' : 'Your video links list is empty. Searching a source automatically.');
    kickWorker();
  } catch (error) {
    if (!/UNIQUE/i.test(String(error.message))) console.error('[scheduler]', error);
  }
}

// Publish one ready Reel from the reserve at a set post time.
// Each post time runs at most once per day, and the daily limit is respected.
export function publishFromReserveAtTime(time) {
  const config = getConfig();
  if (!config.scheduleEnabled || !config.autoPublish) return;
  if (!configReadiness(config).checks.canPublish) {
    // Keep the reserve safe. Do not take Reels out of it before publishing works.
    addLog(null, 'info', 'Publish skipped: connect Instagram and finish publishing setup first.');
    return;
  }
  const now = new Date();
  const timezone = config.timezone || 'UTC';
  const dateKey = localDateKey(now, timezone);
  const publishSlot = `${dateKey}|pub-${time}`;
  if (db.prepare('SELECT id FROM jobs WHERE publish_slot = ?').get(publishSlot)) return;
  const limit = dailyPublishLimit(config);
  const publishedToday = countPublishedToday(dateKey, timezone);
  if (publishedToday >= limit) {
    addLog(null, 'info', `Publish at ${time} (${timezone}) skipped: the daily limit of ${limit} Reel${limit === 1 ? '' : 's'} is reached.`);
    return;
  }
  const row = db.prepare(`SELECT id FROM jobs WHERE ${RESERVE_FILTER} ORDER BY id ASC LIMIT 1`).get();
  if (!row) {
    addLog(null, 'info', `No ready Reel in the reserve to publish at ${time}.`);
    return;
  }
  updateJob(row.id, {
    status: 'queued',
    step: 'publish_queued',
    progress: 90,
    error: null,
    publish_requested: 1,
    publish_slot: publishSlot,
  });
  addLog(row.id, 'info', `Publish queued from the post schedule (${time}, ${timezone}).`);
  kickWorker();
}

function runPostTime(time) {
  const config = getConfig();
  if (!config.scheduleEnabled) return;
  if (config.continuousProduction) publishFromReserveAtTime(time);
  else createSlotJob(time);
}

function tick() {
  if (tickInProgress) return;
  tickInProgress = true;
  try {
    const config = getConfig();
    if (!config.scheduleEnabled) return;
    const currentTime = localTimeKey(new Date(), config.timezone || 'UTC');
    if (Array.isArray(config.scheduleTimes) && config.scheduleTimes.includes(currentTime)) {
      runPostTime(currentTime);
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
    const everyMs = minutes * 60 * 1000;
    // Refill the reserve when it is below the target. Posting uses the post times only.
    productionTimer = setInterval(createProductionJob, everyMs);
    productionTimer.unref?.();
    productionKickoff = setTimeout(createProductionJob, 15000);
    productionKickoff.unref?.();
  }

  const timezone = config.timezone || 'UTC';
  for (const time of config.scheduleTimes || []) {
    const [hour, minute] = time.split(':').map(Number);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) continue;
    try {
      const task = cron.schedule(`${minute} ${hour} * * *`, () => runPostTime(time), { timezone });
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
  return tasks.length + (productionTimer ? 1 : 0);
}
