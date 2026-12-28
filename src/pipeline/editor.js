import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FONTS_SRC, MEDIA_DIR, TMP_DIR } from '../db.js';
import { redactSensitive } from '../secrets.js';

export function runCommand(command, args, { cwd, timeoutMs = 420000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (stdout.length < 500000) stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 100000) stderr = stderr.slice(-100000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') reject(new Error(`${command} is not installed. The Docker image installs it automatically.`));
      else reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr: redactSensitive(stderr), timedOut });
    });
  });
}

export async function probeDuration(file) {
  const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
  const result = await runCommand(ffprobe, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    file,
  ], { timeoutMs: 30000 });
  if (result.code !== 0) throw new Error('Could not read the downloaded video.');
  const duration = Number(result.stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('The downloaded video has no readable duration.');
  return duration;
}

export async function probeResolution(file) {
  const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
  const result = await runCommand(ffprobe, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0',
    file,
  ], { timeoutMs: 30000 });
  if (result.code !== 0) return { width: 0, height: 0 };
  const parts = result.stdout.trim().split(',');
  return { width: Number(parts[0]) || 0, height: Number(parts[1]) || 0 };
}

function zoomExpression(duration, intensityKey, enabled) {
  if (!enabled) return null;
  const intensity = intensityKey === 'subtle' ? 0.55 : intensityKey === 'strong' ? 1.45 : 1;
  const frames = Math.max(1, Math.round(duration * 30));
  const slow = (0.085 * intensity / frames).toFixed(6);
  const base = (1.025 + 0.02 * intensity).toFixed(3);
  const punch = (0.075 * intensity).toFixed(3);
  const pulses = [0, 0.24, 0.52, 0.8].map((f) => Math.round(duration * f * 30));
  const pulseTerms = pulses.map((frame) => `${punch}*exp(-pow((on-${frame})/9,2))`).join('+');
  return `${base}+${slow}*on+${pulseTerms}`;
}

// Small hosts (for example Render free: 0.1 CPU, 512 MB RAM) cannot encode 1080x1920 in time and memory.
// RENDER_SCALE=1080|720, RENDER_PRESET and FFMPEG_THREADS override the automatic choice.
function renderProfile() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const memGb = os.totalmem() / (1024 ** 3);
  const low = memGb < 1 || cpus < 2;
  const requested = String(process.env.RENDER_SCALE || '').trim();
  const width = requested === '1080' ? 1080 : requested === '720' ? 720 : (low ? 720 : 1080);
  return {
    low,
    width,
    height: Math.round((width * 16) / 9),
    threads: Math.max(1, Number(process.env.FFMPEG_THREADS) || (low ? 1 : Math.min(4, cpus))),
    preset: String(process.env.RENDER_PRESET || '').trim() || (low ? 'veryfast' : 'fast'),
    timeoutMs: low ? 1500000 : 600000,
  };
}

export async function renderReel({ sourcePath, tempDir, jobId, clipStart, clipEnd, assContent, config, musicPath }) {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const duration = Math.max(1, clipEnd - clipStart);
  const profile = renderProfile();
  fs.writeFileSync(path.join(tempDir, 'captions.ass'), assContent, 'utf8');
  const fontsDir = path.join(tempDir, 'fonts');
  fs.mkdirSync(fontsDir, { recursive: true });
  for (const font of ['Anton-Regular.ttf', 'ArchivoBlack-Regular.ttf']) {
    const src = path.join(FONTS_SRC, font);
    if (!fs.existsSync(src)) throw new Error(`Missing font file: ${font}`);
    fs.copyFileSync(src, path.join(fontsDir, font));
  }

  const filters = [
    `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${profile.width}:${profile.height}`,
    'fps=30',
  ];
  const zoom = zoomExpression(duration, config.zoomIntensity, config.zoomEffect);
  if (zoom) {
    filters.push(`zoompan=z='${zoom}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${profile.width}x${profile.height}:fps=30`);
  }
  if (config.colorEffect) {
    filters.push('eq=contrast=1.08:saturation=1.16:brightness=0.012:gamma=0.985');
    filters.push('unsharp=5:5:0.55:5:5:0.0');
  }
  if (config.flashEffect) {
    filters.push('fade=t=in:st=0:d=0.16:color=white');
  }
  if (config.colorEffect) {
    filters.push('vignette=angle=PI/4.8');
  }
  if (config.burnCaptions && assContent) {
    filters.push("subtitles=filename=captions.ass:fontsdir=fonts");
  }
  filters.push('format=yuv420p');

  const audioFilters = [
    'loudnorm=I=-14:TP=-1.5:LRA=11',
    'afade=t=in:st=0:d=0.10',
    `afade=t=out:st=${Math.max(0, duration - 0.32).toFixed(3)}:d=0.32`,
  ];
  const hasMusic = Boolean(musicPath && fs.existsSync(musicPath));
  const speechFilters = audioFilters.join(',');
  let filterGraph;
  if (hasMusic) {
    filterGraph = `[0:v]${filters.join(',')}[v];[0:a]${speechFilters}[speech];[1:a]volume=0.16,afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0, duration - 1.2).toFixed(3)}:d=1.2[music];[speech][music]amix=inputs=2:duration=first:dropout_transition=2[a]`;
  } else {
    filterGraph = `[0:v]${filters.join(',')}[v];[0:a]${speechFilters}[a]`;
  }

  const outPath = path.join(tempDir, 'reel.mp4');
  const inputArgs = hasMusic
    ? [
        '-ss', clipStart.toFixed(3),
        '-t', duration.toFixed(3),
        '-i', sourcePath,
        '-stream_loop', '-1',
        '-t', duration.toFixed(3),
        '-i', musicPath,
      ]
    : [
        '-ss', clipStart.toFixed(3),
        '-t', duration.toFixed(3),
        '-i', sourcePath,
      ];
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    ...inputArgs,
    '-filter_complex', filterGraph,
    ...(profile.low ? ['-filter_threads', '1', '-filter_complex_threads', '1'] : []),
    '-map', '[v]', '-map', '[a]',
    '-t', duration.toFixed(3),
    '-c:v', 'libx264', '-preset', profile.preset, '-crf', '20',
    '-threads', String(profile.threads),
    ...(profile.low ? ['-x264-params', 'sync-lookahead=0:rc-lookahead=10:bframes=0'] : []),
    '-maxrate', '8M', '-bufsize', '16M',
    '-profile:v', 'high', '-level', '4.2',
    '-pix_fmt', 'yuv420p', '-r', '30',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart',
    outPath,
  ];
  const result = await runCommand(ffmpeg, args, { cwd: tempDir, timeoutMs: profile.timeoutMs });
  if (result.code !== 0 || !fs.existsSync(outPath)) {
    const tail = (result.stderr || '').trim().split('\n').slice(-3).join(' ').slice(0, 500);
    throw new Error(`Video render failed${result.timedOut ? ' (timed out)' : ''}: ${tail || 'unknown FFmpeg error'}`);
  }

  const token = `${jobId}-${Date.now().toString(36)}`;
  const finalName = `reel-${token}.mp4`;
  const thumbName = `reel-${token}.jpg`;
  const finalPath = path.join(MEDIA_DIR, finalName);
  fs.copyFileSync(outPath, finalPath);

  const thumbAt = Math.min(1.4, Math.max(0.15, duration * 0.12));
  const thumbResult = await runCommand(ffmpeg, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-ss', thumbAt.toFixed(2), '-i', outPath,
    '-frames:v', '1', '-q:v', '3',
    path.join(tempDir, 'thumb.jpg'),
  ], { cwd: tempDir, timeoutMs: 60000 });
  let finalThumbName = thumbName;
  if (thumbResult.code === 0 && fs.existsSync(path.join(tempDir, 'thumb.jpg'))) {
    fs.copyFileSync(path.join(tempDir, 'thumb.jpg'), path.join(MEDIA_DIR, thumbName));
  } else {
    finalThumbName = null;
  }

  return { outputFile: finalName, thumbFile: finalThumbName, outputPath: finalPath };
}

export function makeTempDir(jobId) {
  const dir = path.join(TMP_DIR, `job-${jobId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function safeRemoveDir(dir) {
  if (!dir || !dir.startsWith(TMP_DIR)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup failures.
  }
}
