import { spawn } from 'node:child_process';
import { redactSensitive } from '../secrets.js';

export const DEFAULT_HOOK_WORDS = [
  'secret', 'nobody', 'stop', 'never', 'dont', "don't", 'why', 'how', 'what', 'you', 'your', 'if', 'when',
  'everyone', 'most', 'truth', 'mistake', 'mistakes', 'fear', 'pain', 'dream', 'dreams', 'success', 'discipline',
  'habit', 'habits', 'mindset', 'life', 'change', 'start', 'today', 'now', 'listen', 'imagine', 'think', 'wrong',
  'hard', 'easy', 'weak', 'strong', 'rich', 'poor', 'money', 'time', 'future', 'past', 'regret', 'win', 'lose',
  'give', 'quit', 'focus', 'consistency', 'purpose', 'peace', 'struggle', 'battle', 'fight', 'prove', 'remember',
  'important', 'powerful', 'simple', 'actually', 'really', 'need', 'needs', 'want', 'deserve', 'world', 'people',
  'person', 'choice', 'choose', 'decide', 'decision', 'better', 'best', 'worse', 'problem', 'solution', 'excuse',
  'excuses', 'comfort', 'zone', 'sacrifice', 'promise', 'future', 'alone', 'anxiety', 'overthinking', 'confidence',
];
const QUESTION_STARTERS = new Set(['what', 'why', 'how', 'who', 'when', 'where', 'is', 'are', 'do', 'does', 'did', 'can', 'could', 'would', 'should', 'have', 'has', 'if']);
const FILLER_STARTS = new Set(['and', 'but', 'so', 'because', 'well', 'okay', 'ok', 'yeah', 'like', 'i', 'mean', 'you', 'know', 'then', 'now', 'just', 'actually', 'basically']);
const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function cleanTitle(title) {
  return String(title || '')
    .replace(/#\w+/g, ' ')
    .replace(/[\[(][^\])]*[\])]/g, ' ')
    .replace(/\b(official|motivational speech|motivation|speech|video|audio|hd|4k|full|part)\b/gi, ' ')
    .replace(/[|•·–—]+/g, ' ')
    .replace(/[^\p{L}\p{N}'’\s?!.,]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function makeHookText(windowWords, title, maxWords = 6) {
  let list = windowWords.map((w) => w.text);
  while (list.length > 2 && FILLER_STARTS.has(norm(list[0]))) list.shift();
  let text = list.slice(0, maxWords).join(' ').replace(/[.,;:]+$/g, '').trim();
  const enoughWords = (value) => value.split(/\s+/).filter(Boolean).length >= 2;
  if (!enoughWords(text)) text = cleanTitle(title).split(/\s+/).slice(0, maxWords).join(' ');
  if (!enoughWords(text)) text = 'STOP SCROLLING';
  text = text.replace(/^[^\p{L}\p{N}]+/u, '').toUpperCase();
  if (!text) text = 'STOP SCROLLING';
  return text.slice(0, 42).trim();
}

export function pickHighlightFromWords(words, { duration, minDuration, maxDuration, customHookWords, sourceId, title }) {
  if (!Array.isArray(words) || words.length < 8 || duration < 8) return null;
  const min = Math.max(8, Math.min(minDuration, maxDuration, duration));
  const max = Math.max(min, Math.min(maxDuration, duration));
  const target = Math.min(max, Math.max(min, (min + max) / 2));
  const hookSet = new Set(DEFAULT_HOOK_WORDS.map(norm));
  for (const custom of String(customHookWords || '').split(/[\n,;]+/)) {
    const value = norm(custom);
    if (value) hookSet.add(value);
  }

  let best = null;
  for (let i = 0; i < words.length - 5; i += 1) {
    const startTime = words[i].start;
    if (startTime >= duration - min * 0.65) break;
    let j = i;
    while (j + 1 < words.length && words[j + 1].start - startTime <= target) j += 1;
    // If the target overshoots max, walk back one word.
    while (j > i && words[j].start - startTime > max) j -= 1;
    const span = words[j].start - startTime;
    const clipStart = Math.max(0, startTime - 0.12);
    let clipEnd = Math.min(duration, Math.max(words[j].end, startTime + target) + 0.32);
    if (clipEnd - clipStart > max) clipEnd = clipStart + max;
    if (clipEnd - clipStart < min - 0.25) continue;
    if (span < Math.min(target, max) * 0.55) continue;

    const windowWords = words.slice(i, j + 1);
    const first = windowWords.slice(0, 8);
    const gapBefore = i === 0 ? 2 : startTime - words[i - 1].end;
    const prevText = i > 0 ? words[i - 1].text : '';
    let score = 0;

    first.forEach((w, idx) => {
      const n = norm(w.text);
      if (hookSet.has(n)) score += 2.25;
      if (idx === 0 && hookSet.has(n)) score += 2.7;
      if (idx === 0 && QUESTION_STARTERS.has(n)) score += 2.4;
      if (idx < 2 && /^[A-Z][a-z]/.test(w.text)) score += 0.25;
    });
    // Reward a clean start at a pause or sentence boundary.
    score += gapBefore >= 0.38 ? 1.3 : -0.9;
    if (/[.!?]$/.test(prevText)) score += 1.0;
    const allHookCount = windowWords.filter((w) => hookSet.has(norm(w.text))).length;
    score += Math.min(3.2, allHookCount * 0.28);
    score += Math.min(2.2, windowWords.filter((w) => /[!?]$/.test(w.text)).length * 0.7);
    const seconds = Math.max(1, windowWords[windowWords.length - 1].start - startTime);
    const density = windowWords.length / seconds;
    if (density >= 2.0 && density <= 3.8) score += 0.8;
    else if (density < 1.2) score -= 1.4;
    // Small deterministic tie-breaker so repeated jobs can vary.
    score += (hashString(`${sourceId || title || ''}|${i}`) % 1000) / 1000 * 0.4;

    if (!best || score > best.score) {
      const hookTokens = windowWords.slice(0, 6).filter((w) => hookSet.has(norm(w.text)));
      const opening = makeHookText(windowWords, title);
      best = {
        score,
        index: i,
        clipStart,
        clipEnd,
        hookText: opening,
        transcriptExcerpt: windowWords.map((w) => w.text).join(' ').slice(0, 900),
        windowWords,
        reason: hookTokens.length
          ? `Hook words (${[...new Set(hookTokens.map((w) => w.text.toLowerCase()))].slice(0, 3).join(', ')}) with a clean opening`
          : 'Natural pause and strong speech density',
      };
    }
  }
  return best;
}

function runAudioDecode(sourcePath) {
  return new Promise((resolve, reject) => {
    const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
    const args = ['-v', 'error', '-i', sourcePath, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'];
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let total = 0;
    let stderr = '';
    const maxBytes = 48 * 1024 * 1024;
    child.stdout.on('data', (chunk) => {
      if (total < maxBytes) {
        chunks.push(chunk);
        total += chunk.length;
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(redactSensitive(stderr.trim().split('\n').pop() || 'Audio analysis failed.')));
      resolve(Buffer.concat(chunks));
    });
  });
}

export async function pickHighlightFromAudio(sourcePath, { duration, minDuration, maxDuration, sourceId, title }) {
  if (!Number.isFinite(duration) || duration < 8) throw new Error('The source video is too short.');
  const min = Math.max(8, Math.min(minDuration, maxDuration, duration));
  const max = Math.max(min, Math.min(maxDuration, duration));
  const target = Math.min(max, Math.max(min, (min + max) / 2));
  let pcm;
  try {
    pcm = await runAudioDecode(sourcePath);
  } catch {
    pcm = null;
  }

  if (pcm && pcm.length >= 16000) {
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
    const frameSize = 2000; // 0.25 s at 8 kHz
    const frameCount = Math.floor(samples.length / frameSize);
    const energy = new Float64Array(frameCount);
    for (let f = 0; f < frameCount; f += 1) {
      let sum = 0;
      const base = f * frameSize;
      for (let s = 0; s < frameSize; s += 1) {
        const v = samples[base + s] / 32768;
        sum += v * v;
      }
      energy[f] = Math.sqrt(sum / frameSize);
    }
    const windowFrames = Math.min(frameCount, Math.max(1, Math.round(target / 0.25)));
    let best = null;
    for (let start = 0; start + windowFrames <= frameCount; start += 1) {
      let sum = 0;
      let peak = 0;
      for (let k = 0; k < windowFrames; k += 1) {
        const v = energy[start + k];
        sum += v;
        if (v > peak) peak = v;
      }
      const mean = sum / windowFrames;
      let variance = 0;
      for (let k = 0; k < windowFrames; k += 1) variance += (energy[start + k] - mean) ** 2;
      const std = Math.sqrt(variance / windowFrames);
      const prevStart = Math.max(0, start - 6);
      let prevMean = mean;
      if (start > 0) {
        let p = 0;
        for (let k = prevStart; k < start; k += 1) p += energy[k];
        prevMean = p / (start - prevStart);
      }
      const onset = Math.max(0, mean - prevMean);
      const score = mean + std * 0.6 + peak * 0.25 + onset * 1.8 + (hashString(`${sourceId || title || ''}|${start}`) % 100) / 100000;
      if (!best || score > best.score) best = { score, start };
    }
    if (best) {
      const clipStart = Math.max(0, Math.min(duration - Math.min(target, duration), best.start * 0.25));
      const clipEnd = Math.min(duration, clipStart + target);
      return {
        clipStart,
        clipEnd,
        hookText: makeHookText([], title, 6),
        transcriptExcerpt: '',
        windowWords: [],
        reason: 'Strongest audio energy peak in the video',
        score: best.score,
      };
    }
  }

  // Last resort: use a window right after any long intro.
  const introOffset = Math.min(Math.max(0, duration * 0.12), Math.max(0, duration - target));
  return {
    clipStart: introOffset,
    clipEnd: Math.min(duration, introOffset + target),
    hookText: makeHookText([], title, 6),
    transcriptExcerpt: '',
    windowWords: [],
    reason: 'Default clip window (no captions or audio analysis available)',
    score: 0,
  };
}
