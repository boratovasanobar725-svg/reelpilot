// Cloud backup on GitHub, for hosts without a persistent disk and without Supabase keys.
// It keeps the SQLite database and the rendered Reels in a private GitHub repository.
// Each sync writes one fresh commit (no parent), so the repository stays small.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const API = 'https://api.github.com';
const env = (name) => String(process.env[name] || '').trim();

export function githubSettings() {
  return {
    token: env('GITHUB_BACKUP_TOKEN') || env('GITHUB_TOKEN'),
    repo: env('GITHUB_BACKUP_REPO'),
    branch: env('GITHUB_BACKUP_BRANCH') || 'main',
    keepMedia: Math.max(5, Number(env('GITHUB_BACKUP_KEEP_MEDIA')) || 40),
  };
}

export function githubEnabled() {
  const { token, repo } = githubSettings();
  return Boolean(token && /^[^/\s]+\/[^/\s]+$/.test(repo));
}

const MAX_BYTES = Math.max(5, Number(env('GITHUB_MAX_FILE_MB')) || 30) * 1024 * 1024;

function encodePath(remotePath) {
  return String(remotePath).split('/').map(encodeURIComponent).join('/');
}

function headers(extra = {}) {
  return {
    Authorization: `Bearer ${githubSettings().token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ReelPilot',
    ...extra,
  };
}

async function api(remotePath, { method = 'GET', body, timeout = 120000 } = {}) {
  const response = await fetch(`${API}${remotePath}`, {
    method,
    headers: headers(body ? { 'Content-Type': 'application/json' } : {}),
    body,
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const error = new Error(`GitHub ${method} ${remotePath} failed (${response.status}): ${text.slice(0, 200)}`);
    error.status = response.status;
    throw error;
  }
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

let ready = false;
let activeBranch = '';

async function ensureRepo() {
  if (ready) return;
  const { repo, branch } = githubSettings();
  let response = await fetch(`${API}/repos/${repo}`, { headers: headers(), signal: AbortSignal.timeout(30000) });
  if (response.status === 404) {
    const [owner, name] = repo.split('/');
    const me = await api('/user');
    const createUrl = me.login === owner ? '/user/repos' : `/orgs/${owner}/repos`;
    await api(createUrl, {
      method: 'POST',
      body: JSON.stringify({ name, private: true, auto_init: true, description: 'ReelPilot backup: database and rendered Reels' }),
    });
  } else if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub repo check failed (${response.status}): ${text.slice(0, 200)}`);
  }
  activeBranch = branch;
  // An empty repository has no branch yet. Make one initial commit so the branch exists.
  let hasBranch = false;
  try {
    await api(`/repos/${repo}/git/ref/heads/${encodeURIComponent(activeBranch)}`);
    hasBranch = true;
  } catch (error) {
    if (error.status !== 404 && error.status !== 409) throw error;
  }
  if (!hasBranch) {
    const info = await api(`/repos/${repo}`);
    if (info.default_branch) activeBranch = info.default_branch;
    try {
      await api(`/repos/${repo}/git/ref/heads/${encodeURIComponent(activeBranch)}`);
    } catch (error) {
      if (error.status !== 404 && error.status !== 409) throw error;
      await api(`/repos/${repo}/contents/README.md`, {
        method: 'PUT',
        body: JSON.stringify({
          message: 'Start ReelPilot backup',
          content: Buffer.from('# ReelPilot backup\n\nThe database and rendered Reels are stored here.\n').toString('base64'),
          branch: activeBranch,
        }),
      });
    }
  }
  ready = true;
}

// Returns Map<path, blob sha> for every file in the current backup commit.
async function readTree() {
  const { repo } = githubSettings();
  const ref = await api(`/repos/${repo}/git/ref/heads/${encodeURIComponent(activeBranch)}`);
  const commitSha = ref?.object?.sha;
  if (!commitSha) throw new Error('Backup branch has no commit.');
  const commit = await api(`/repos/${repo}/git/commits/${commitSha}`);
  const tree = await api(`/repos/${repo}/git/trees/${commit.tree.sha}?recursive=1`);
  const files = new Map();
  for (const entry of tree.tree || []) {
    if (entry.type === 'blob') files.set(entry.path, entry.sha);
  }
  return files;
}

async function uploadBlob(buffer) {
  const { repo } = githubSettings();
  const result = await api(`/repos/${repo}/git/blobs`, {
    method: 'POST',
    body: JSON.stringify({ content: buffer.toString('base64'), encoding: 'base64' }),
  });
  return result.sha;
}

async function commitTree(entries, changes) {
  const { repo } = githubSettings();
  const next = new Map(entries);
  for (const [file, sha] of changes) {
    if (sha) next.set(file, sha);
    else next.delete(file);
  }
  const tree = await api(`/repos/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({
      tree: [...next.entries()].map(([file, sha]) => ({ path: file, mode: '100644', type: 'blob', sha })),
    }),
  });
  const commit = await api(`/repos/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message: 'ReelPilot backup', tree: tree.sha, parents: [] }),
  });
  await api(`/repos/${repo}/git/refs/heads/${encodeURIComponent(activeBranch)}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha, force: true }),
  });
}

async function downloadRaw(remotePath, destPath) {
  const { repo } = githubSettings();
  const response = await fetch(
    `${API}/repos/${repo}/contents/${encodePath(remotePath)}?ref=${encodeURIComponent(activeBranch)}`,
    { headers: headers({ Accept: 'application/vnd.github.raw+json' }), signal: AbortSignal.timeout(180000) },
  );
  if (!response.ok || !response.body) return false;
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destPath));
  return true;
}

function mediaOrder(name) {
  const match = /^reel-(\d+)-/.exec(String(name));
  return match ? Number(match[1]) : 0;
}

let dirty = false;
let running = false;
let rerun = false;
let timer = null;
const tooBig = new Set();
const pruned = new Set();

export function scheduleSync() {
  if (!githubEnabled()) return;
  dirty = true;
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    syncNow().catch(() => {});
  }, 4000);
  timer.unref?.();
}

export async function syncNow() {
  if (!githubEnabled()) return;
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  try {
    await ensureRepo();
    const entries = await readTree();
    const changes = new Map();
    const { db, MEDIA_DIR, TMP_DIR } = await import('./db.js');

    if (dirty) {
      const snap = path.join(TMP_DIR, `cloud-gh-${process.pid}.db`);
      fs.rmSync(snap, { force: true });
      db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
      try {
        const sha = await uploadBlob(fs.readFileSync(snap));
        if (entries.get('reelpilot.db') !== sha) changes.set('reelpilot.db', sha);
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
    const remoteMedia = new Set([...entries.keys()].filter((p) => p.startsWith('media/')).map((p) => p.slice(6)));
    for (const name of names) {
      const remotePath = `media/${name}`;
      if (remoteMedia.has(name) || tooBig.has(remotePath) || pruned.has(name)) continue;
      const file = path.join(MEDIA_DIR, name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size === 0) continue;
      if (stat.size > MAX_BYTES) {
        tooBig.add(remotePath);
        console.warn(`[cloud] ${name} is larger than the GitHub upload limit and stays on this server only.`);
        continue;
      }
      try {
        const sha = await uploadBlob(fs.readFileSync(file));
        changes.set(remotePath, sha);
        remoteMedia.add(name);
      } catch (error) {
        console.warn('[cloud] GitHub media backup failed for', name, '-', error.message);
        break;
      }
    }

    // Keep only the files that current jobs still use (the reserve). Published
    // Reels are removed from the backup, so the repository stays small.
    const keep = new Set();
    for (const row of db.prepare('SELECT output_file, thumb_file FROM jobs WHERE output_file IS NOT NULL OR thumb_file IS NOT NULL').all()) {
      if (row.output_file) keep.add(String(row.output_file));
      if (row.thumb_file) keep.add(String(row.thumb_file));
    }
    for (const name of remoteMedia) {
      if (keep.has(name)) continue;
      if (changes.has(`media/${name}`)) continue;
      changes.set(`media/${name}`, null);
      pruned.add(name);
    }

    if (changes.size) {
      await commitTree(entries, changes);
      console.log(`[cloud] GitHub backup updated (${changes.size} file${changes.size === 1 ? '' : 's'}).`);
    }
  } catch (error) {
    console.warn('[cloud] GitHub sync failed:', error.message);
  } finally {
    running = false;
    if (rerun) {
      rerun = false;
      scheduleSync();
    }
  }
}

export async function restoreDatabaseIfMissing(dbPath) {
  if (!githubEnabled()) return false;
  try {
    if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0) return false;
    await ensureRepo();
    const entries = await readTree();
    if (!entries.has('reelpilot.db')) return false;
    const tmp = `${dbPath}.restore-${process.pid}`;
    const ok = await downloadRaw('reelpilot.db', tmp);
    if (!ok) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    fs.renameSync(tmp, dbPath);
    console.log('[cloud] Restored the database from GitHub backup.');
    return true;
  } catch (error) {
    console.warn('[cloud] GitHub restore failed:', error.message);
    return false;
  }
}

export async function fetchMedia(name) {
  if (!githubEnabled()) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(name || ''))) return null;
  const { MEDIA_DIR } = await import('./db.js');
  const dest = path.join(MEDIA_DIR, name);
  if (fs.existsSync(dest)) return dest;
  const part = `${dest}.${process.pid}-${Date.now()}.part`;
  try {
    await ensureRepo();
    const ok = await downloadRaw(`media/${name}`, part);
    if (!ok) {
      fs.rmSync(part, { force: true });
      return null;
    }
    fs.renameSync(part, dest);
    return dest;
  } catch (error) {
    fs.rmSync(part, { force: true });
    console.warn('[cloud] GitHub media download failed for', name, '-', error.message);
    return null;
  }
}
