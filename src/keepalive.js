// Render free stops a web service after 15 minutes without HTTP traffic.
// A long render has no browser requests, so the service can stop in the middle of a job.
// This module pings our own public health URL to keep the service awake:
// - while a job is queued or running, always;
// - all the time when cloud backup is off, so the in-memory data survives sleep.
import { db } from './db.js';
import { getConfig } from './settings.js';
import { cloudEnabled } from './cloud.js';

const PING_EVERY_MS = 8 * 60 * 1000;
let timer = null;
let lastPing = 0;
let pinging = false;

function publicUrl() {
  const fromEnv = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (fromEnv) return fromEnv;
  const saved = String(getConfig().publicBaseUrl || '').replace(/\/+$/, '');
  return /^https:\/\//i.test(saved) ? saved : '';
}

export async function pingIfBusy() {
  if (pinging) return;
  const url = publicUrl();
  if (!url) return;
  const automationOn = Boolean(getConfig().scheduleEnabled);
  if (cloudEnabled() && !automationOn) {
    // With cloud backup, sleep is safe between jobs. Only stay awake during active work.
    const active = db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE status IN ('queued', 'running')").get().count;
    if (!active) return;
  }
  // When automation is on, stay awake all the time so the reserve and publish timers run.
  if (Date.now() - lastPing < PING_EVERY_MS) return;
  pinging = true;
  try {
    const response = await fetch(`${url}/api/health`, {
      headers: { 'user-agent': 'reelpilot-keepalive' },
      signal: AbortSignal.timeout(15000),
    });
    if (response.ok) lastPing = Date.now();
  } catch {
    // The next check tries again.
  } finally {
    pinging = false;
  }
}

export function startKeepAlive() {
  if (timer) return;
  if (String(process.env.KEEP_AWAKE || '').toLowerCase() === 'off') return;
  timer = setInterval(() => {
    pingIfBusy().catch(() => {});
  }, 60 * 1000);
  timer.unref?.();
  pingIfBusy().catch(() => {});
}

export function stopKeepAlive() {
  if (timer) clearInterval(timer);
  timer = null;
}
