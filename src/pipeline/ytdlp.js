import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from '../db.js';
import { redactSensitive } from '../secrets.js';
import { envProxyUrl } from '../settings.js';

function resolveYtdlp() {
  const configured = process.env.YTDLP_PATH || 'yt-dlp';
  if (configured.includes('/') || configured.includes('\\')) return configured;
  if (configured !== 'yt-dlp') return configured;
  const userInstall = path.join(os.homedir(), '.local', 'bin', 'yt-dlp');
  if (fs.existsSync(userInstall)) return userInstall;
  return configured;
}

export function runYtDlp(args, { timeoutMs = 180000, maxOutput = 24 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveYtdlp(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxOutput) stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 200000) stderr = stderr.slice(-200000);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error('yt-dlp is not installed. The Docker image installs it automatically.'));
      } else {
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr: redactSensitive(stderr), timedOut });
    });
  });
}

function authArgs(config, secrets) {
  const args = [];
  if (secrets.ytCookies) {
    const cookiePath = path.join(DATA_DIR, 'youtube-cookies.txt');
    fs.writeFileSync(cookiePath, secrets.ytCookies, { mode: 0o600 });
    try {
      fs.chmodSync(cookiePath, 0o600);
    } catch {
      // Ignore chmod failures on unusual filesystems.
    }
    args.push('--cookies', cookiePath);
  }
  const proxy = config.proxyUrl || envProxyUrl();
  if (proxy) args.push('--proxy', proxy);
  return args;
}

function baseArgs() {
  return ['--no-warnings', '--ignore-config', '--js-runtimes', 'node'];
}

export function youtubeErrorMessage(stderr) {
  const text = String(stderr || '');
  if (/Sign in to confirm you.?re not a bot/i.test(text)) {
    return 'YouTube blocked this server with a bot check. Add YouTube cookies in Settings → Source access, or use a residential proxy.';
  }
  if (/Requested format is not available/i.test(text)) return 'YouTube did not offer a downloadable format for this video.';
  if (/Video unavailable|Private video|removed/i.test(text)) return 'This video is unavailable, private, or removed.';
  if (/age.?(restricted|gate)/i.test(text)) return 'This video is age restricted. YouTube cookies from an eligible account may help.';
  if (/HTTP Error 429|Too Many Requests/i.test(text)) return 'YouTube is rate limiting downloads. Try again later.';
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return redactSensitive(lines[lines.length - 1] || 'yt-dlp failed').replace(/^ERROR:\s*/i, '').slice(0, 400);
}

export async function searchYouTube(query, limit, config, secrets) {
  const args = [
    ...baseArgs(),
    ...authArgs(config, secrets),
    '--flat-playlist',
    '--playlist-end', String(limit),
    '-J',
    `ytsearch${limit}:${query}`,
  ];
  const result = await runYtDlp(args, { timeoutMs: 90000 });
  if (result.code !== 0) throw new Error(youtubeErrorMessage(result.stderr));
  try {
    const data = JSON.parse(result.stdout);
    return (data.entries || []).map((entry) => ({
      id: entry.id,
      title: entry.title || 'Untitled video',
      channel: entry.channel || entry.uploader || '',
      duration: Number(entry.duration) || 0,
      viewCount: Number(entry.view_count) || 0,
      url: entry.url?.startsWith('http') ? entry.url : `https://www.youtube.com/watch?v=${entry.id}`,
      query,
    }));
  } catch {
    throw new Error('YouTube search returned an unexpected response.');
  }
}

export async function searchChannel(channelUrl, limit, config, secrets) {
  const args = [
    ...baseArgs(),
    ...authArgs(config, secrets),
    '--flat-playlist',
    '--playlist-end', String(limit),
    '-J',
    channelUrl,
  ];
  const result = await runYtDlp(args, { timeoutMs: 90000 });
  if (result.code !== 0) throw new Error(youtubeErrorMessage(result.stderr));
  try {
    const data = JSON.parse(result.stdout);
    return (data.entries || []).filter(Boolean).map((entry) => ({
      id: entry.id,
      title: entry.title || 'Untitled video',
      channel: entry.channel || entry.uploader || data.channel || data.uploader || '',
      duration: Number(entry.duration) || 0,
      viewCount: Number(entry.view_count) || 0,
      url: entry.url?.startsWith('http') ? entry.url : `https://www.youtube.com/watch?v=${entry.id}`,
      query: 'channel',
    }));
  } catch {
    throw new Error('The channel listing returned an unexpected response.');
  }
}

export async function downloadSubtitles(url, dir, config, secrets) {
  const language = config.captionLanguage || 'en';
  const args = [
    ...baseArgs(),
    ...authArgs(config, secrets),
    '--no-playlist',
    '--skip-download',
    '--write-subs',
    '--write-auto-subs',
    '--sub-langs', `${language}.*,${language}`,
    '--sub-format', 'json3/vtt/best',
    '-P', dir,
    '-o', 'source.%(ext)s',
    url,
  ];
  const result = await runYtDlp(args, { timeoutMs: 75000 });
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => /\.(json3|vtt)$/i.test(f)).map((f) => path.join(dir, f))
    : [];
  return { ok: result.code === 0, files, error: result.code === 0 ? null : youtubeErrorMessage(result.stderr) };
}

export async function downloadVideo(url, dir, config, secrets) {
  const args = [
    ...baseArgs(),
    ...authArgs(config, secrets),
    '--no-playlist',
    '--no-part',
    '--retries', '3',
    '--fragment-retries', '3',
    '--socket-timeout', '20',
    '-f', 'bestvideo[height>=720][height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height>=720][height<=1080][ext=mp4]/best[height<=1080][ext=mp4]/best[height<=1080]/best',
    '--merge-output-format', 'mp4',
    '--remux-video', 'mp4',
    '-P', dir,
    '-o', 'source.%(ext)s',
    url,
  ];
  const result = await runYtDlp(args, { timeoutMs: 280000 });
  if (result.code !== 0) {
    return { ok: false, error: youtubeErrorMessage(result.stderr), timedOut: result.timedOut };
  }
  const files = fs.readdirSync(dir);
  const media = files.find((f) => f === 'source.mp4')
    || files.find((f) => /^source\.(mp4|mov|mkv|webm)$/i.test(f));
  if (!media) return { ok: false, error: 'The download finished without a video file.' };
  return { ok: true, file: path.join(dir, media) };
}

// Download a direct video link, such as a public Archive.org file. No yt-dlp or keys needed.
export async function downloadDirectVideo(url, dir, { timeoutMs = 240000, maxBytes = 180 * 1024 * 1024 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const file = path.join(dir, 'source.mp4');
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'ReelPilot/1.0 (video downloader)' },
    });
    if (!response.ok || !response.body) {
      return { ok: false, error: `The source answered HTTP ${response.status}.` };
    }
    const type = response.headers.get('content-type') || '';
    if (/^text\/html/i.test(type)) {
      return { ok: false, error: 'The source returned a web page instead of a video.' };
    }
    const expected = Number(response.headers.get('content-length')) || 0;
    if (expected > maxBytes) return { ok: false, error: 'The source video is too large.' };
    fs.mkdirSync(dir, { recursive: true });
    const out = fs.createWriteStream(file);
    let total = 0;
    try {
      for await (const chunk of response.body) {
        total += chunk.length;
        if (total > maxBytes) {
          out.destroy();
          fs.rmSync(file, { force: true });
          return { ok: false, error: 'The source video is too large.' };
        }
        if (!out.write(chunk)) await once(out, 'drain');
      }
      await new Promise((resolve, reject) => {
        out.on('error', reject);
        out.on('finish', resolve);
        out.end();
      });
    } catch (error) {
      out.destroy();
      throw error;
    }
    if (total < 50000) return { ok: false, error: 'The downloaded file is too small to be a video.' };
    return { ok: true, file };
  } catch (error) {
    return {
      ok: false,
      error: error?.name === 'AbortError' ? 'The download timed out.' : redactSensitive(error?.message || 'Download failed.'),
    };
  } finally {
    clearTimeout(timer);
  }
}

// Save a small caption file that belongs to the same public library item.
export async function downloadAuxFile(url, dir, name) {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
      headers: { 'User-Agent': 'ReelPilot/1.0 (caption loader)' },
    });
    if (!response.ok) return null;
    const text = await response.text();
    if (text.length < 20 || text.length > 3 * 1024 * 1024) return null;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, text, 'utf8');
    return file;
  } catch {
    return null;
  }
}
