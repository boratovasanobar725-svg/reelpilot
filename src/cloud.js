// Cloud backup for hosts without a persistent disk (for example Render free plan).
// It copies the SQLite database and the rendered Reels to a Supabase Storage bucket,
// or to a private GitHub repository when Supabase keys are not set.
// On a fresh instance, the database is restored at startup and media files are
// downloaded on first request.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as github from './cloud-github.js';

const env = (name) => String(process.env[name] || '').trim();

export function cloudSettings() {
  const url = env('SUPABASE_URL').replace(/\/+$/, '');
  const key = env('SUPABASE_SERVICE_ROLE_KEY') || env('SUPABASE_SERVICE_KEY') || env('SUPABASE_KEY');
  const bucket = env('SUPABASE_BUCKET') || 'reelpilot';
  return { url, key, bucket };
}

export function cloudBackend() {
  const { url, key } = cloudSettings();
  if (url && key) return 'supabase';
  if (github.githubEnabled()) return 'github';
  return '';
}

export function cloudEnabled() {
  return Boolean(cloudBackend());
}

const MAX_MEDIA_BYTES = Math.max(5, Number(env('CLOUD_MAX_FILE_MB')) || 45) * 1024 * 1024;

function encodePath(remotePath) {
  return String(remotePath).split('/').map(encodeURIComponent).join('/');
}

function authHeaders() {
  const { key } = cloudSettings();
  return { apikey: key, Authorization: `Bearer ${key}` };
}

function contentTypeFor(name) {
  const lower = String(name).toLowerCase();
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

let bucketReady = false;

async function ensureBucket() {
  if (bucketReady) return;
  const { url, bucket } = cloudSettings();
  const response = await fetch(`${url}/storage/v1/bucket`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bucket, name: bucket, public: false }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok && response.status !== 409) {
    const text = await response.text().catch(() => '');
    // A duplicate bucket can come back as 400.
    if (!/already exists|duplicate/i.test(text)) {
      throw new Error(`Bucket check failed (${response.status}): ${text.slice(0, 200)}`);
    }
  }
  bucketReady = true;
}

async function uploadRemote(remotePath, localFile, contentType) {
  const { url, bucket } = cloudSettings();
  const body = Readable.toWeb(fs.createReadStream(localFile));
  const response = await fetch(`${url}/storage/v1/object/${bucket}/${encodePath(remotePath)}`, {
    method: 'POST',
    headers: {
      ...authHeaders(),
      'Content-Type': contentType || 'application/octet-stream',
      'x-upsert': 'true',
    },
    body,
    duplex: 'half',
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Upload ${remotePath} failed (${response.status}): ${text.slice(0, 200)}`);
  }
}

async function downloadRemote(remotePath, destPath) {
  const { url, bucket } = cloudSettings();
  const response = await fetch(`${url}/storage/v1/object/authenticated/${bucket}/${encodePath(remotePath)}`, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok || !response.body) return false;
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destPath));
  return true;
}

async function listRemote(prefix) {
  const { url, bucket } = cloudSettings();
  const response = await fetch(`${url}/storage/v1/object/list/${bucket}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefix, limit: 1000, offset: 0 }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) return null;
  const rows = await response.json().catch(() => null);
  return Array.isArray(rows) ? rows : [];
}

// Called from db.js before the SQLite database is opened.
export async function restoreDatabaseIfMissing(dbPath) {
  if (cloudBackend() === 'github') return github.restoreDatabaseIfMissing(dbPath);
  if (!cloudEnabled()) return false;
  try {
    if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0) return false;
    await ensureBucket();
    const tmp = `${dbPath}.restore-${process.pid}`;
    const ok = await downloadRemote('reelpilot.db', tmp);
    if (!ok) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    fs.renameSync(tmp, dbPath);
    console.log('[cloud] Restored the database from cloud backup.');
    return true;
  } catch (error) {
    console.warn('[cloud] Restore failed:', error.message);
    return false;
  }
}

const uploaded = new Set();
const tooBig = new Set();
let listed = false;
let dirty = false;
let running = false;
let rerun = false;
let debounceTimer = null;
let interval = null;

export function scheduleCloudSync() {
  const backend = cloudBackend();
  if (!backend) return;
  if (backend === 'github') {
    github.scheduleSync();
    return;
  }
  dirty = true;
  if (debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    syncNow().catch(() => {});
  }, 4000);
  debounceTimer.unref?.();
}

async function refreshUploaded() {
  const rows = await listRemote('media');
  if (!rows) return false;
  for (const row of rows) {
    const name = String(row?.name || '');
    if (name) uploaded.add(name.startsWith('media/') ? name : `media/${name}`);
  }
  return true;
}

export async function syncNow() {
  if (cloudBackend() === 'github') return github.syncNow();
  if (!cloudEnabled()) return;
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  try {
    await ensureBucket();
    if (!listed) listed = await refreshUploaded();
    const { db, MEDIA_DIR, TMP_DIR } = await import('./db.js');

    if (dirty) {
      const snap = path.join(TMP_DIR, `cloud-${process.pid}.db`);
      fs.rmSync(snap, { force: true });
      db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
      try {
        await uploadRemote('reelpilot.db', snap, 'application/octet-stream');
        dirty = false;
      } finally {
        fs.rmSync(snap, { force: true });
      }
    }

    let names = [];
    try {
      names = fs.readdirSync(MEDIA_DIR);
    } catch {
      names = [];
    }
    for (const name of names) {
      const remote = `media/${name}`;
      if (uploaded.has(remote) || tooBig.has(remote)) continue;
      const file = path.join(MEDIA_DIR, name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size === 0) continue;
      if (stat.size > MAX_MEDIA_BYTES) {
        tooBig.add(remote);
        console.warn(`[cloud] ${name} is larger than the upload limit and stays on this server only.`);
        continue;
      }
      try {
        await uploadRemote(remote, file, contentTypeFor(name));
        uploaded.add(remote);
      } catch (error) {
        console.warn('[cloud] Media backup failed for', name, '-', error.message);
        break;
      }
    }
  } catch (error) {
    console.warn('[cloud] Sync failed:', error.message);
  } finally {
    running = false;
    if (rerun) {
      rerun = false;
      scheduleCloudSync();
    }
  }
}

// Download one rendered file from the cloud when it is missing on this instance.
export async function fetchMediaFromCloud(name) {
  if (cloudBackend() === 'github') return github.fetchMedia(name);
  if (!cloudEnabled()) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(name || ''))) return null;
  const { MEDIA_DIR } = await import('./db.js');
  const dest = path.join(MEDIA_DIR, name);
  if (fs.existsSync(dest)) return dest;
  const part = `${dest}.${process.pid}-${Date.now()}.part`;
  try {
    await ensureBucket();
    const ok = await downloadRemote(`media/${name}`, part);
    if (!ok) {
      fs.rmSync(part, { force: true });
      return null;
    }
    fs.renameSync(part, dest);
    uploaded.add(`media/${name}`);
    return dest;
  } catch (error) {
    fs.rmSync(part, { force: true });
    console.warn('[cloud] Media download failed for', name, '-', error.message);
    return null;
  }
}

export function startCloudSync() {
  if (!cloudEnabled() || interval) return;
  console.log(`[cloud] Backup is on (${cloudBackend()}). The database and Reels are copied to cloud storage.`);
  interval = setInterval(() => {
    syncNow().catch(() => {});
  }, 30000);
  interval.unref?.();
  // Copy anything that was made before a restart.
  if (dirty) scheduleCloudSync();
}

export async function flushCloudSync(timeoutMs = 8000) {
  if (!cloudEnabled()) return;
  const work = syncNow();
  await Promise.race([work.catch(() => {}), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
}

export function cloudState() {
  return { enabled: cloudEnabled(), backend: cloudBackend(), dirty, running };
}
