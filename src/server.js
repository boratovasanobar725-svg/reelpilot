import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

try {
  if (fs.existsSync(path.resolve('.env'))) process.loadEnvFile(path.resolve('.env'));
} catch {
  // Environment variables from the host still work without a .env file.
}

const express = (await import('express')).default;
const { db, DATA_DIR, MEDIA_DIR, TMP_DIR, FONTS_SRC, addLog, addLibraryVideo, createJob, getJob, getLibraryVideo, jobWarnings, listLibraryVideos, removeLibraryVideo, updateJob } = await import('./db.js');
const { getConfig, saveConfig, getSecrets, publicConfig, applyConfigPatch, configReadiness, parseSourceLinks } = await import('./settings.js');
const { nextScheduledRun } = await import('./time.js');
const { testInstagramConnection } = await import('./pipeline/instagram.js');
const { kickWorker, workerState, recoverInterruptedJobs } = await import('./worker.js');
const { startKeepAlive, stopKeepAlive } = await import('./keepalive.js');
const { cloudEnabled, fetchMediaFromCloud, flushCloudSync, startCloudSync } = await import('./cloud.js');
const { createProductionJob, reschedule, startScheduler, stopScheduler, scheduledTaskCount } = await import('./scheduler.js');
const { probeDuration } = await import('./pipeline/editor.js');
const { redactSensitive } = await import('./secrets.js');
const { purgeUnsafeReserveJobs } = await import('./pipeline/safety.js');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const APP_SECRET = process.env.APP_SECRET || '';
const SESSION_COOKIE = 'reelpilot_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

if (!DASHBOARD_PASSWORD) {
  console.error('DASHBOARD_PASSWORD is not set. Add it to the environment before starting ReelPilot.');
  process.exit(1);
}
if (!APP_SECRET) {
  console.error('APP_SECRET is not set. Add it to the environment before starting ReelPilot.');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production') {
  const weakSecrets = new Set([
    'local-preview-secret-change-me-before-production',
    'replace-with-a-long-random-string',
    'reelpilot-demo',
    'replace-with-your-dashboard-password',
  ]);
  if (weakSecrets.has(APP_SECRET) || weakSecrets.has(DASHBOARD_PASSWORD) || APP_SECRET.length < 24 || DASHBOARD_PASSWORD.length < 10) {
    console.error('Production needs strong, non-default APP_SECRET and DASHBOARD_PASSWORD values.');
    process.exit(1);
  }
}

function cleanupOldTemp() {
  try {
    for (const entry of fs.readdirSync(TMP_DIR)) {
      fs.rmSync(path.join(TMP_DIR, entry), { recursive: true, force: true });
    }
  } catch {
    // Ignore temp cleanup failures.
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function sign(value) {
  return crypto.createHmac('sha256', APP_SECRET).update(value).digest('base64url');
}

function createSessionToken() {
  const expires = Date.now() + SESSION_TTL_MS;
  const payload = `${expires}.${crypto.randomBytes(16).toString('base64url')}`;
  return { token: `${payload}.${sign(payload)}`, maxAge: Math.floor(SESSION_TTL_MS / 1000) };
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expires, nonce, signature] = parts;
  const payload = `${expires}.${nonce}`;
  const expected = sign(payload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return Number(expires) > Date.now();
}

function setSessionCookie(req, res, token, maxAge) {
  const parts = [`${SESSION_COOKIE}=${encodeURIComponent(token)}`, 'HttpOnly', 'Path=/', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (req.secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function passwordMatches(input) {
  const a = crypto.createHash('sha256').update(String(input || '')).digest();
  const b = crypto.createHash('sha256').update(DASHBOARD_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

const loginAttempts = new Map();
function loginAllowed(ip) {
  const now = Date.now();
  const windowStart = now - 15 * 60 * 1000;
  const recent = (loginAttempts.get(ip) || []).filter((t) => t > windowStart);
  loginAttempts.set(ip, recent);
  return recent.length < 10;
}
function recordFailedLogin(ip) {
  const list = loginAttempts.get(ip) || [];
  list.push(Date.now());
  loginAttempts.set(ip, list);
}

function isAuthed(req) {
  return verifySessionToken(parseCookies(req)[SESSION_COOKIE]);
}

function requireAuth(req, res, next) {
  if (!isAuthed(req)) return res.status(401).json({ error: 'Please sign in to continue.' });
  return next();
}

function serializeJob(job) {
  if (!job) return null;
  const { publish_requested: publishRequested, ...rest } = job;
  return {
    ...rest,
    publishRequested: publishRequested === 1,
    publishUncertain: job.publish_uncertain === 1,
    warnings: jobWarnings(job),
    mediaUrl: job.output_file ? `/media/${job.output_file}` : null,
    thumbUrl: job.thumb_file ? `/media/${job.thumb_file}` : null,
  };
}

function isPrivateHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return false;
}

function requestBaseUrl(req) {
  const envUrl = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (envUrl) return envUrl.replace(/\/+$/, '');
  // Prefer proxy headers, then the Host header. Never suggest an internal address.
  for (const hostHeader of [req.get('x-forwarded-host'), req.get('host')]) {
    const firstHost = String(hostHeader || '').split(',')[0].trim();
    if (!firstHost) continue;
    let hostname = '';
    try { hostname = new URL(`http://${firstHost}`).hostname; } catch { hostname = ''; }
    if (hostname && !isPrivateHostname(hostname)) return `${req.protocol}://${firstHost}`.replace(/\/+$/, '');
  }
  // Some preview proxies rewrite Host and omit X-Forwarded-Host. The browser's
  // Referer still carries the public page origin.
  for (const header of [req.get('referer'), req.get('origin')]) {
    if (!header) continue;
    try {
      const parsed = new URL(header);
      if (/^https?:$/.test(parsed.protocol) && !isPrivateHostname(parsed.hostname)) return parsed.origin;
    } catch {
      // Ignore malformed headers.
    }
  }
  return '';
}

function buildState(req) {
  const config = getConfig();
  const runtimeBase = requestBaseUrl(req);
  const readiness = configReadiness(config, runtimeBase);
  const jobs = db.prepare('SELECT * FROM jobs ORDER BY id DESC LIMIT 60').all().map(serializeJob);
  const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all().map((r) => [r.status, Number(r.count)]));
  const logs = db.prepare('SELECT id, job_id, level, message, created_at FROM logs ORDER BY id DESC LIMIT 90').all().reverse();
  const nextRun = config.scheduleEnabled ? nextScheduledRun(config.scheduleTimes, config.timezone) : null;
  const activeCount = db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE status IN ('queued', 'running')").get().count;
  const library = listLibraryVideos().map((item) => ({
    id: Number(item.id),
    name: item.original_name || item.file_name,
    size: Number(item.size) || 0,
    duration: Number(item.duration) || 0,
    status: item.status,
    usedUntil: Number(item.used_until) || 0,
    reelsMade: Number(item.reels_made) || 0,
    createdAt: item.created_at,
  }));
  return {
    authenticated: true,
    settings: publicConfig(config),
    checks: readiness.checks,
    publicBaseUrl: readiness.publicBaseUrl,
    suggestedBaseUrl: readiness.publicBaseUrl || runtimeBase,
    sourceQueueRemaining: parseSourceLinks(config.sourceLinks).length,
    schedule: {
      enabled: Boolean(config.scheduleEnabled),
      times: config.scheduleTimes,
      timezone: config.timezone,
      nextRun,
      activeTasks: scheduledTaskCount(),
    },
    jobs,
    library,
    stats: {
      published: counts.published || 0,
      ready: counts.ready || 0,
      failed: counts.failed || 0,
      queued: (counts.queued || 0) + (counts.running || 0),
      total: Object.values(counts).reduce((a, b) => a + b, 0),
    },
    worker: { ...workerState(), activeCount },
    cloudBackup: cloudEnabled(),
    logs: logs.map((l) => ({ ...l, message: redactSensitive(l.message) })),
    serverTime: new Date().toISOString(),
    igApiVersion: process.env.IG_API_VERSION || 'v27.0',
  };
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(express.json({ limit: '1mb' }));

// Block cross-origin state changes. Same-origin browser requests and server-side calls pass.
app.use('/api', (req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = req.get('origin');
    if (origin) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = '';
      }
      const allowedHosts = new Set([req.get('host'), req.get('x-forwarded-host')].filter(Boolean));
      // Some preview proxies rewrite Host. Browsers still send Sec-Fetch-Site,
      // which a cross-site page cannot forge.
      const sameOriginFetch = req.get('sec-fetch-site') === 'same-origin';
      if (!allowedHosts.has(originHost) && !sameOriginFetch) {
        return res.status(403).json({ error: 'Cross-origin requests are not allowed.' });
      }
    }
  }
  return next();
});

app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, service: 'reelpilot', time: new Date().toISOString() });
});

app.post('/api/login', (req, res) => {
  const ip = req.ip || 'unknown';
  if (!loginAllowed(ip)) return res.status(429).json({ error: 'Too many sign-in attempts. Wait 15 minutes and try again.' });
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!passwordMatches(password)) {
    recordFailedLogin(ip);
    return res.status(401).json({ error: 'That password is not correct.' });
  }
  loginAttempts.delete(ip);
  const { token, maxAge } = createSessionToken();
  setSessionCookie(req, res, token, maxAge);
  return res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  setSessionCookie(req, res, '', 0);
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ authenticated: isAuthed(req) });
});

app.get('/api/state', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(buildState(req));
});

app.put('/api/settings', requireAuth, (req, res) => {
  const patch = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const before = getConfig();
  const result = applyConfigPatch(patch, before);
  if (!result.ok) return res.status(400).json({ error: result.errors.join(' ') });
  const next = { ...result.config };
  // The user only needs to paste keys. Find the public URL from this request, and start automation on the first keys.
  const runtimeBase = requestBaseUrl(req);
  if (runtimeBase) next.publicBaseUrl = runtimeBase;
  const wasConnected = configReadiness(before).checks.instagram;
  const nowConnected = configReadiness(next).checks.instagram;
  if (!wasConnected && nowConnected) {
    next.scheduleEnabled = true;
    next.autoPublish = true;
  }
  if (!nowConnected) next.autoPublish = false;
  saveConfig(next);
  reschedule();
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ ok: true, state: buildState(req) });
});

app.post('/api/jobs/:id/publish', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid job ID.' });
  const job = getJob(id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (job.status === 'published') return res.status(409).json({ error: 'This Reel is already published.' });
  if (!job.output_file) return res.status(409).json({ error: 'This job does not have a rendered video yet.' });
  if (['queued', 'running'].includes(job.status)) return res.status(409).json({ error: 'This job is already in the queue.' });
  if (job.publish_uncertain === 1 && req.body?.confirm !== true) {
    return res.status(409).json({ error: 'An earlier publish of this Reel failed or was interrupted. It may already be on Instagram. Check Instagram first, then confirm to publish again.' });
  }
  const { checks } = configReadiness();
  if (!checks.rights) return res.status(409).json({ error: 'Confirm that you own or have permission to reuse the source videos in Settings first.' });
  if (!checks.instagram) return res.status(409).json({ error: 'Connect Instagram in Settings before publishing.' });
  if (!checks.publicUrl) return res.status(409).json({ error: 'Set a public HTTPS app URL in Settings before publishing.' });
  updateJob(id, { status: 'queued', step: 'publish_queued', progress: 90, error: null, publish_requested: 1 });
  addLog(id, 'info', 'Publish requested from the dashboard.');
  kickWorker();
  return res.status(202).json({ ok: true, job: serializeJob(getJob(id)) });
});

app.post('/api/jobs/:id/retry', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid job ID.' });
  const job = getJob(id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (job.status !== 'failed') return res.status(409).json({ error: 'Only failed jobs can be retried.' });
  if (job.output_file) {
    if (job.publish_uncertain === 1 && req.body?.confirm !== true) {
      return res.status(409).json({ error: 'An earlier publish of this Reel failed or was interrupted. It may already be on Instagram. Check Instagram first, then confirm to publish again.' });
    }
    const { checks } = configReadiness();
    if (!checks.rights) return res.status(409).json({ error: 'Confirm that you own or have permission to reuse the source videos in Settings first.' });
    if (!checks.instagram) return res.status(409).json({ error: 'Connect Instagram in Settings before publishing.' });
    if (!checks.publicUrl) return res.status(409).json({ error: 'Set a public HTTPS app URL in Settings before publishing.' });
    updateJob(id, { status: 'queued', step: 'publish_queued', progress: 90, error: null, publish_requested: 1 });
    addLog(id, 'info', 'Publish retry queued.');
  } else {
    updateJob(id, { status: 'queued', step: 'queued', progress: 0, error: null, warnings: [], publish_requested: 1 });
    addLog(id, 'info', 'Retry queued.');
  }
  kickWorker();
  return res.status(202).json({ ok: true, job: serializeJob(getJob(id)) });
});

app.post('/api/batch', requireAuth, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const sources = Array.isArray(body.sources) ? body.sources : (typeof body.sources === 'string' ? body.sources.split(/\r?\n/) : []);
  const clean = sources.map((s) => String(s || '').trim()).filter(Boolean);
  if (!clean.length) return res.status(400).json({ error: 'Paste at least one video link.' });
  const publish = body.publish === true;
  const created = [];
  for (const source of clean) {
    const job = createJob({ type: 'manual', sourceUrl: source, publish });
    created.push(job.id);
  }
  addLog(null, 'info', `Batch queued ${created.length} video${created.length === 1 ? '' : 's'}.`);
  kickWorker();
  return res.status(202).json({ ok: true, jobIds: created });
});

// Video base: long MP4 videos uploaded by the user. No size limit. Each video is
// cut into many Reels and leaves the base by itself when it is used up.
app.post('/api/library/upload', requireAuth, (req, res) => {
  const rawName = String(req.headers['x-filename'] || 'video.mp4');
  const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'video.mp4';
  if (!/\.mp4$/i.test(safeName)) {
    req.resume();
    return res.status(400).json({ error: 'Only MP4 videos are accepted.' });
  }
  const uploadsDir = path.join(DATA_DIR, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const dest = path.join(uploadsDir, `${Date.now()}-lib-${safeName}`);
  let received = 0;
  let aborted = false;
  const out = fs.createWriteStream(dest);
  req.on('data', (chunk) => { received += chunk.length; });
  req.on('aborted', () => {
    aborted = true;
    out.destroy();
    fs.rm(dest, { force: true }, () => {});
  });
  req.pipe(out);
  out.on('error', () => {
    if (!res.headersSent) res.status(500).json({ error: 'Could not save the uploaded file.' });
  });
  out.on('finish', async () => {
    if (aborted) return;
    if (!received) {
      fs.rm(dest, { force: true }, () => {});
      if (!res.headersSent) res.status(400).json({ error: 'The uploaded file is empty.' });
      return;
    }
    let duration = 0;
    try {
      duration = await probeDuration(dest);
    } catch {
      duration = 0;
    }
    if (!duration || duration < 6) {
      fs.rm(dest, { force: true }, () => {});
      if (!res.headersSent) res.status(400).json({ error: 'This MP4 cannot be read or is shorter than 6 seconds.' });
      return;
    }
    try {
      const item = addLibraryVideo({ fileName: path.basename(dest), originalName: rawName, size: received, duration });
      addLog(null, 'info', `Video added to the base: ${rawName} (${Math.round(duration)}s).`);
      createProductionJob();
      if (!res.headersSent) {
        res.status(202).json({ ok: true, item: { id: Number(item.id), name: item.original_name, duration: item.duration, size: item.size } });
      }
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ error: error.message || 'Upload failed.' });
    }
  });
});

app.delete('/api/library/:id', requireAuth, (req, res) => {
  const item = getLibraryVideo(req.params.id);
  if (!item) return res.status(404).json({ error: 'Video not found in the base.' });
  if (item.status === 'processing') return res.status(409).json({ error: 'This video is in use right now. Try again after the current run.' });
  try {
    fs.rmSync(path.join(DATA_DIR, 'uploads', item.file_name), { force: true });
  } catch {
    // Ignore a missing file.
  }
  removeLibraryVideo(item.id);
  addLog(null, 'info', `Video removed from the base: ${item.original_name || item.file_name}.`);
  return res.json({ ok: true });
});

// Clear old Reels: delete every Reel row that is not queued or running.
app.post('/api/jobs/clear-old', requireAuth, (req, res) => {
  const old = db.prepare("SELECT * FROM jobs WHERE status NOT IN ('queued', 'running')").all();
  for (const job of old) {
    try {
      if (job.output_file) fs.rmSync(path.join(MEDIA_DIR, job.output_file), { force: true });
      if (job.thumb_file) fs.rmSync(path.join(MEDIA_DIR, job.thumb_file), { force: true });
    } catch {
      // The cloud backup removes unused files at the next sync.
    }
  }
  db.prepare("DELETE FROM jobs WHERE status NOT IN ('queued', 'running')").run();
  addLog(null, 'info', `Cleared ${old.length} old Reel${old.length === 1 ? '' : 's'}.`);
  return res.json({ ok: true, deleted: old.length });
});

app.delete('/api/jobs/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid job ID.' });
  const job = getJob(id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (job.status === 'published') return res.status(409).json({ error: 'Published Reels cannot be deleted here.' });
  if (['queued', 'running'].includes(job.status)) return res.status(409).json({ error: 'This job is running. Try again when it is done.' });
  try {
    if (job.output_file) fs.rmSync(path.join(MEDIA_DIR, job.output_file), { force: true });
    if (job.thumb_file) fs.rmSync(path.join(MEDIA_DIR, job.thumb_file), { force: true });
  } catch {
    // The cloud backup removes unused files at the next sync.
  }
  db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
  addLog(null, 'info', `Reel job ${id} deleted.`);
  return res.json({ ok: true });
});

app.post('/api/upload-video', requireAuth, (req, res) => {
  const rawName = String(req.headers['x-filename'] || 'upload.mp4');
  const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'upload.mp4';
  const uploadsDir = path.join(DATA_DIR, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const dest = path.join(uploadsDir, `${Date.now()}-${safeName}`);
  let received = 0;
  const out = fs.createWriteStream(dest);
  req.on('data', (chunk) => {
    received += chunk.length;
  });
  req.pipe(out);
  out.on('error', () => {
    if (!res.headersSent) res.status(500).json({ error: 'Could not save the uploaded file.' });
  });
  out.on('finish', () => {
    if (!received) {
      fs.rm(dest, { force: true }, () => {});
      if (!res.headersSent) res.status(400).json({ error: 'The uploaded file is empty.' });
      return;
    }
    try {
      const publish = req.query.publish === '1';
      const job = createJob({ type: 'upload', sourceUrl: `local:${dest}`, publish });
      addLog(job.id, 'info', `Uploaded video saved: ${safeName}`);
      kickWorker();
      if (!res.headersSent) res.status(202).json({ ok: true, jobId: job.id });
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ error: error.message || 'Upload failed.' });
    }
  });
});

app.post('/api/test-instagram', requireAuth, async (req, res) => {
  const config = getConfig();
  const secrets = getSecrets(config);
  const { checks } = configReadiness(config);
  if (!checks.instagram) {
    return res.status(400).json({
      error: config.publishProvider === 'uploadpost'
        ? 'Save the Upload-Post profile name and API key first.'
        : 'Save the Instagram user ID and access token first.',
    });
  }
  try {
    const result = await testInstagramConnection(config, secrets);
    if (result.host && result.host !== config.igHost) saveConfig({ ...config, igHost: result.host });
    return res.json({ ok: true, username: result.username, id: result.id });
  } catch (error) {
    return res.status(400).json({ error: redactSensitive(error.message || 'Could not connect to Instagram.') });
  }
});

app.use('/fonts', express.static(FONTS_SRC, { maxAge: '7d', fallthrough: false }));

// Rendered files live on local disk. If a restart removed them, fetch them from the cloud backup.
app.get('/media/:name', async (req, res, next) => {
  const name = String(req.params.name || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return res.status(404).json({ error: 'File not found.' });
  let file = path.join(MEDIA_DIR, name);
  if (!fs.existsSync(file)) {
    const restored = await fetchMediaFromCloud(name);
    if (!restored) return res.status(404).json({ error: 'File not found.' });
    file = restored;
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
  return res.sendFile(file, { dotfiles: 'deny' }, (error) => {
    if (error) next(error);
  });
});

app.use(express.static(PUBLIC_DIR, { index: false, maxAge: 0 }));

app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'The request is too large.' });
  if (err?.status === 404) return res.status(404).json({ error: 'File not found.' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body.' });
  console.error('[server]', err);
  return res.status(500).json({ error: 'Something went wrong on the server.' });
});

// Keep the saved public URL in sync with the hosted URL, so publishing needs no manual setup.
function syncPublicBaseUrl() {
  const envBase = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (!envBase) return;
  const config = getConfig();
  if (config.publicBaseUrl !== envBase) saveConfig({ ...config, publicBaseUrl: envBase });
}

// Initialize persistent state, clean leftovers from a previous process, and start the scheduler.
db.prepare("UPDATE source_videos SET status = 'waiting' WHERE status = 'processing'").run();
recoverInterruptedJobs();
purgeUnsafeReserveJobs();
cleanupOldTemp();
syncPublicBaseUrl();
startCloudSync();
startScheduler();
startKeepAlive();
kickWorker();

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`ReelPilot is listening on http://0.0.0.0:${PORT}`);
  console.log(`Data folder: ${path.resolve(process.env.DATA_DIR || 'data')}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  stopScheduler();
  stopKeepAlive();
  // Save the latest state to the cloud backup before the instance stops.
  flushCloudSync().finally(() => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  });
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
