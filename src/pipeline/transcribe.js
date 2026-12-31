import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runCommand } from './editor.js';

function fileExists(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function resolveWhisperCli() {
  const candidates = [
    process.env.WHISPER_CLI,
    path.join(process.cwd(), 'tools', 'whisper', 'whisper-bin-ubuntu-x64', 'whisper-cli'),
    '/usr/local/bin/whisper-cli',
    '/usr/bin/whisper-cli',
    'whisper-cli',
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (fileExists(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return null;
}

function resolveWhisperModel() {
  const candidates = [
    process.env.WHISPER_MODEL,
    // Multilingual model: Uzbek and other languages need it.
    '/opt/whisper/models/ggml-base.bin',
    path.join(process.cwd(), 'tools', 'whisper', 'models', 'ggml-base.bin'),
    '/opt/whisper/models/ggml-small.bin',
    '/opt/whisper/ggml-base.bin',
    '/usr/share/whisper/ggml-base.bin',
    // English-only models as a last resort.
    '/opt/whisper/models/ggml-tiny.en.bin',
    path.join(process.cwd(), 'tools', 'whisper', 'models', 'ggml-tiny.en.bin'),
    '/opt/whisper/models/ggml-base.en.bin',
  ];
  for (const candidate of candidates) {
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

function whisperTimeoutMs() {
  const value = Number(process.env.WHISPER_TIMEOUT_MS);
  if (Number.isFinite(value) && value >= 30000) return Math.min(value, 1800000);
  return 8 * 60 * 1000;
}

function runWhisper(cli, model, audioPath, outputBase, language) {
  return new Promise((resolve, reject) => {
    const threads = Math.max(1, Math.min(4, Number(process.env.WHISPER_THREADS) || 2));
    const lang = /^[a-z]{2,3}$/.test(String(language || '')) ? String(language) : 'auto';
    const args = [
      '-m', model,
      '-f', audioPath,
      '-l', lang,
      '-t', String(threads),
      '-ojf',
      '-of', outputBase,
      '-np',
      '-wt', '0.01',
    ];
    const child = spawn(cli, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LD_LIBRARY_PATH: path.dirname(cli) },
    });
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`Speech recognition took longer than ${Math.round(whisperTimeoutMs() / 1000)} seconds.`));
    }, whisperTimeoutMs());
    timer.unref?.();
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(stderr.trim().split('\n').pop() || 'Whisper failed.'));
      else resolve();
    });
  });
}

function cleanWord(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function isSpecialToken(text) {
  const value = String(text || '').trim();
  if (!value) return true;
  if (/^\[.*\]$/.test(value)) return true;
  if (/^[_<>]/.test(value)) return true;
  if (/music|applause|laughter|inaudible/i.test(value)) return true;
  return false;
}

export function whisperAvailable() {
  return Boolean(resolveWhisperCli() && resolveWhisperModel());
}

// Transcribe the whole source, or one clip when start/duration are given.
// Word times are relative to the start of the transcribed part.
export async function transcribeVideo(sourcePath, onEvent = () => {}, { start = 0, duration = 0, language = 'auto' } = {}) {
  const cli = resolveWhisperCli();
  const model = resolveWhisperModel();
  if (!cli || !model) return [];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelpilot-stt-'));
  const audioPath = path.join(tempDir, 'audio.wav');
  const outputBase = path.join(tempDir, 'transcript');

  try {
    const clipArgs = duration > 0
      ? ['-ss', Number(start).toFixed(3), '-t', Number(duration).toFixed(3)]
      : [];
    const ffmpegResult = await runCommand('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      ...clipArgs,
      '-i', sourcePath,
      '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'pcm_s16le',
      audioPath,
    ], { timeoutMs: 300000 });
    if (ffmpegResult.code !== 0 || !fs.existsSync(audioPath)) return [];

    onEvent({ type: 'start', model: path.basename(model) });
    await runWhisper(cli, model, audioPath, outputBase, language);
    onEvent({ type: 'done' });
    const jsonPath = `${outputBase}.json`;
    if (!fs.existsSync(jsonPath)) return [];
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const raw = [];
    const entries = Array.isArray(data?.transcription) ? data.transcription : [];
    for (const entry of entries) {
      const tokens = Array.isArray(entry?.tokens) ? entry.tokens : [];
      let current = null;
      const flushCurrent = () => {
        if (current && current.text.trim()) {
          const text = cleanWord(current.text);
          if (!isSpecialToken(text) && /[\p{L}\p{N}]/u.test(text)) {
            let start = Math.max(0, current.start / 1000);
            let end = Math.max(start + 0.12, current.end / 1000);
            raw.push({ text, start, end });
          }
        }
        current = null;
      };
      for (const token of tokens) {
        const tokenText = String(token?.text || '');
        if (isSpecialToken(tokenText.trim())) {
          // Special markers reset word boundaries.
          flushCurrent();
          continue;
        }
        let from = Number(token?.offsets?.from);
        let to = Number(token?.offsets?.to);
        if (!Number.isFinite(from)) continue;
        if (!Number.isFinite(to) || to <= from) to = from + 200;
        const startsNewWord = /^\s/.test(tokenText) || current === null;
        const piece = tokenText.trim();
        if (!piece) continue;
        if (startsNewWord) {
          flushCurrent();
          current = { text: piece, start: from, end: to };
        } else {
          current.text += piece;
          current.end = Math.max(current.end, to);
        }
      }
      flushCurrent();
    }

    const words = [];
    for (const item of raw) {
      const text = cleanWord(item.text);
      if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
      let start = Math.max(0, Number(item.start) || 0);
      if (words.length && start < words[words.length - 1].start - 0.05) continue;
      if (words.length && Math.abs(start - words[words.length - 1].start) < 0.03) {
        start = words[words.length - 1].start + 0.03;
      }
      const end = Math.max(start + 0.12, Number(item.end) || start + 0.4);
      words.push({ text, start, end });
    }
    for (let i = 0; i < words.length; i += 1) {
      const next = words[i + 1];
      const gap = next ? next.start - words[i].start : 0.8;
      words[i].end = words[i].start + Math.min(Math.max(gap, 0.2), 1.2);
    }
    return words;
  } catch (error) {
    onEvent({ type: 'error', message: String(error?.message || error || 'Speech recognition failed.') });
    return [];
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
}
