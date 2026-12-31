import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { restoreDatabaseIfMissing, scheduleCloudSync } from './cloud.js';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');
export const FONTS_SRC = path.resolve(process.cwd(), 'assets', 'fonts');

for (const dir of [DATA_DIR, MEDIA_DIR, TMP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'reelpilot.db');
// On a host without a disk, bring back the last cloud backup before opening the database.
await restoreDatabaseIfMissing(DB_PATH);

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'queued',
    step TEXT NOT NULL DEFAULT 'queued',
    progress INTEGER NOT NULL DEFAULT 0,
    publish_requested INTEGER NOT NULL DEFAULT 1,
    slot_key TEXT UNIQUE,
    source_url TEXT,
    source_id TEXT,
    source_title TEXT,
    source_channel TEXT,
    clip_start REAL,
    clip_end REAL,
    highlight_reason TEXT,
    transcript_excerpt TEXT,
    hook_text TEXT,
    caption TEXT,
    output_file TEXT,
    thumb_file TEXT,
    video_url TEXT,
    ig_container_id TEXT,
    ig_media_id TEXT,
    permalink TEXT,
    publish_slot TEXT,
    publish_started_at TEXT,
    publish_uncertain INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    warnings TEXT NOT NULL DEFAULT '[]',
    restarts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    published_at TEXT
  );
  CREATE TABLE IF NOT EXISTS source_videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_name TEXT NOT NULL,
    original_name TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'waiting',
    used_until REAL NOT NULL DEFAULT 0,
    reels_made INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER,
    level TEXT NOT NULL DEFAULT 'info',
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
  CREATE INDEX IF NOT EXISTS idx_jobs_source ON jobs(source_id);
  CREATE INDEX IF NOT EXISTS idx_logs_job ON logs(job_id, id);
`);

// Small forward migration for databases created before publish control was added.
const jobColumns = db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name);
if (!jobColumns.includes('publish_requested')) {
  db.exec('ALTER TABLE jobs ADD COLUMN publish_requested INTEGER NOT NULL DEFAULT 1');
}
if (!jobColumns.includes('restarts')) {
  db.exec('ALTER TABLE jobs ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0');
}
if (!jobColumns.includes('publish_slot')) {
  db.exec('ALTER TABLE jobs ADD COLUMN publish_slot TEXT');
}
if (!jobColumns.includes('publish_started_at')) {
  db.exec('ALTER TABLE jobs ADD COLUMN publish_started_at TEXT');
}
if (!jobColumns.includes('publish_uncertain')) {
  db.exec('ALTER TABLE jobs ADD COLUMN publish_uncertain INTEGER NOT NULL DEFAULT 0');
}

const nowIso = () => new Date().toISOString();

export function addLog(jobId, level, message) {
  const clean = String(message ?? '').slice(0, 2000);
  db.prepare('INSERT INTO logs (job_id, level, message, created_at) VALUES (?, ?, ?, ?)').run(jobId ?? null, level, clean, nowIso());
  scheduleCloudSync();
}

export function getJob(id) {
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(id)) || null;
}

export function updateJob(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return getJob(id);
  const allowed = new Set([
    'status', 'step', 'progress', 'publish_requested', 'slot_key', 'source_url', 'source_id', 'source_title', 'source_channel',
    'clip_start', 'clip_end', 'highlight_reason', 'transcript_excerpt', 'hook_text', 'caption', 'output_file',
    'thumb_file', 'video_url', 'ig_container_id', 'ig_media_id', 'permalink', 'publish_slot', 'publish_started_at',
    'publish_uncertain', 'error', 'warnings', 'published_at', 'restarts',
  ]);
  const sets = [];
  const values = [];
  for (const key of keys) {
    if (!allowed.has(key)) continue;
    sets.push(`${key} = ?`);
    let value = fields[key];
    if (key === 'warnings' && typeof value !== 'string') value = JSON.stringify(value ?? []);
    values.push(value ?? null);
  }
  if (!sets.length) return getJob(id);
  sets.push('updated_at = ?');
  values.push(nowIso(), Number(id));
  db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  scheduleCloudSync();
  return getJob(id);
}

export function createJob({ type = 'manual', sourceUrl = null, slotKey = null, publish = true } = {}) {
  const now = nowIso();
  const info = db.prepare(`
    INSERT INTO jobs (type, status, step, progress, publish_requested, slot_key, source_url, created_at, updated_at)
    VALUES (?, 'queued', 'queued', 0, ?, ?, ?, ?, ?)
  `).run(type, publish ? 1 : 0, slotKey, sourceUrl, now, now);
  scheduleCloudSync();
  return getJob(Number(info.lastInsertRowid));
}

export function jobWarnings(job) {
  try {
    const parsed = JSON.parse(job?.warnings || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function addWarning(jobId, message) {
  const job = getJob(jobId);
  const warnings = jobWarnings(job);
  warnings.push(String(message).slice(0, 500));
  updateJob(jobId, { warnings });
  addLog(jobId, 'warn', message);
}

export function appendLogs(jobId, level, messages) {
  for (const m of messages) addLog(jobId, level, m);
}

/* ---------------- Video base (uploaded long videos) ---------------- */

export function listLibraryVideos() {
  return db.prepare('SELECT * FROM source_videos ORDER BY id ASC').all();
}

export function getLibraryVideo(id) {
  return db.prepare('SELECT * FROM source_videos WHERE id = ?').get(Number(id)) || null;
}

export function addLibraryVideo({ fileName, originalName, size = 0, duration = 0 }) {
  const now = nowIso();
  const info = db.prepare(`
    INSERT INTO source_videos (file_name, original_name, size, duration, status, used_until, reels_made, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'waiting', 0, 0, ?, ?)
  `).run(fileName, originalName || fileName, Number(size) || 0, Number(duration) || 0, now, now);
  scheduleCloudSync();
  return getLibraryVideo(Number(info.lastInsertRowid));
}

export function updateLibraryVideo(id, fields) {
  const allowed = new Set(['status', 'duration', 'used_until', 'reels_made', 'size', 'original_name']);
  const sets = [];
  const values = [];
  for (const [key, raw] of Object.entries(fields || {})) {
    if (!allowed.has(key)) continue;
    sets.push(`${key} = ?`);
    values.push(raw ?? null);
  }
  if (!sets.length) return getLibraryVideo(id);
  sets.push('updated_at = ?');
  values.push(nowIso(), Number(id));
  db.prepare(`UPDATE source_videos SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  scheduleCloudSync();
  return getLibraryVideo(id);
}

export function removeLibraryVideo(id) {
  db.prepare('DELETE FROM source_videos WHERE id = ?').run(Number(id));
  scheduleCloudSync();
}
