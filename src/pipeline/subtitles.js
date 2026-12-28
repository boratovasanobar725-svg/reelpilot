import fs from 'node:fs';

function parseTimestamp(value) {
  const raw = String(value || '').trim().replace(',', '.');
  const parts = raw.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function cleanToken(text) {
  return String(text || '')
    .replace(/<[^>]*>/g, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[♪♫]/g, ' ')
    .replace(/^\s*(>>|>>>|-)\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeToken(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
}

function isUsableToken(text) {
  return /[\p{L}\p{N}]/u.test(text) && !/^[\[(]?(music|applause|laughter|inaudible)[\])]?$/i.test(text);
}

function dedupeAppend(all, eventWords) {
  const usable = eventWords.filter((w) => isUsableToken(w.text));
  if (!usable.length) return;
  const recent = all.slice(-16);
  let overlap = 0;
  const maxOverlap = Math.min(usable.length, recent.length);
  for (let k = maxOverlap; k >= 1; k -= 1) {
    let same = true;
    for (let i = 0; i < k; i += 1) {
      if (normalizeToken(recent[recent.length - k + i].text) !== normalizeToken(usable[i].text)) {
        same = false;
        break;
      }
    }
    if (same) {
      // A single repeated word counts as a rolling duplicate only when it lands
      // almost immediately after the previous copy. A real repetition after a
      // pause is kept.
      if (k === 1) {
        const gap = usable[0].start - recent[recent.length - 1].start;
        if (gap < 0 || gap > 0.5) continue;
      }
      overlap = k;
      break;
    }
  }
  for (let i = overlap; i < usable.length; i += 1) all.push(usable[i]);
}

export function parseJson3(data) {
  const raw = [];
  const events = Array.isArray(data?.events) ? data.events : [];
  for (const ev of events) {
    if (!Array.isArray(ev?.segs)) continue;
    const base = Number(ev.tStartMs) || 0;
    const eventWords = [];
    for (const seg of ev.segs) {
      const text = cleanToken(seg.utf8);
      if (!text) continue;
      const words = text.split(/\s+/).filter(Boolean);
      const offset = Number(seg.tOffsetMs) || 0;
      words.forEach((word, index) => {
        eventWords.push({ text: word, start: (base + offset + index * 180) / 1000, end: null });
      });
    }
    if (eventWords.length) dedupeAppend(raw, eventWords);
  }
  return finalizeWords(raw);
}

export function parseVtt(content) {
  const raw = [];
  const blocks = String(content || '').replace(/\r/g, '').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const timeIndex = lines.findIndex((l) => l.includes('-->'));
    if (timeIndex === -1) continue;
    const [startRaw, endRaw] = lines[timeIndex].split('-->').map((s) => s.trim().split(/\s+/)[0]);
    const cueStart = parseTimestamp(startRaw);
    const cueEnd = parseTimestamp(endRaw);
    const textLines = lines.slice(timeIndex + 1).join(' ');
    const inlineRegex = /<((?:\d{2}:)?\d{2}:\d{2}\.\d{3})>/g;
    const hasInlineTimes = inlineRegex.test(textLines);
    const cueWords = [];
    if (hasInlineTimes) {
      const clean = textLines.replace(/<(?!\d{2}:\d{2}(?::\d{2})?\.\d{3}>)[^>]*>/g, '');
      const parts = clean.split(/(?=<(?:\d{2}:)?\d{2}:\d{2}\.\d{3}>)/);
      for (const part of parts) {
        const m = /^<((?:\d{2}:)?\d{2}:\d{2}\.\d{3})>([\s\S]*)$/.exec(part.trim());
        const start = m ? parseTimestamp(m[1]) : cueStart;
        const text = cleanToken(m ? m[2] : part);
        if (!text) continue;
        text.split(/\s+/).forEach((word, index) => cueWords.push({ text: word, start: start + index * 180, end: null }));
      }
    } else {
      const words = cleanToken(textLines).split(/\s+/).filter(Boolean);
      const span = Math.max(0.1, cueEnd - cueStart);
      const step = span / Math.max(words.length, 1);
      words.forEach((word, index) => cueWords.push({ text: word, start: cueStart + index * step, end: null }));
    }
    if (cueWords.length) dedupeAppend(raw, cueWords);
  }
  return finalizeWords(raw);
}

function finalizeWords(raw) {
  const words = [];
  for (const w of raw) {
    const text = cleanToken(w.text);
    let start = Math.max(0, Number(w.start) || 0);
    if (!isUsableToken(text)) continue;
    if (words.length && start < words[words.length - 1].start - 0.05) continue;
    if (words.length && Math.abs(start - words[words.length - 1].start) < 0.03) {
      start = words[words.length - 1].start + 0.03;
    }
    words.push({ text, start, end: null });
  }
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const next = words[i + 1];
    const gap = next ? next.start - w.start : 0.8;
    w.end = w.start + Math.min(Math.max(gap, 0.2), 1.2);
  }
  return words;
}

function parseSubtitleFile(file) {
  try {
    const content = fs.readFileSync(file, 'utf8');
    if (/\.json3$/i.test(file)) return parseJson3(JSON.parse(content));
    if (/\.vtt$/i.test(file)) return parseVtt(content);
  } catch {
    // Ignore a broken subtitle track and let the caller try the next one.
  }
  return [];
}

export function wordsFromSubtitleFiles(files) {
  const sorted = [...files].sort((a, b) => {
    const score = (f) => (/\.json3$/i.test(f) ? 0 : 2) + (/(^|[._-])en([._-]|$)/i.test(f) ? 0 : 1);
    return score(a) - score(b);
  });
  for (const file of sorted) {
    const words = parseSubtitleFile(file).filter((w) => w.start >= 0 && w.end > w.start);
    if (words.length >= 8) return words;
  }
  return [];
}

export function wordsInRange(words, start, end) {
  return words
    .filter((w) => w.start >= start - 0.08 && w.start < end - 0.05)
    .map((w) => ({
      text: w.text,
      start: Math.max(w.start, start),
      end: Math.min(Math.max(w.end, w.start + 0.12), end),
    }));
}

function wrapHook(text, maxChars = 16, maxLines = 2) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const lines = [];
  let line = '';
  for (const word of words) {
    if (line && (line + ' ' + word).length > maxChars) {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines.slice(0, maxLines).join('\\N');
}

export function buildAss({ words, hookText, clipStart, clipEnd, config, source }) {
  const toAssTime = (sec) => {
    const safe = Math.max(0, sec);
    const h = Math.floor(safe / 3600);
    const m = Math.floor((safe % 3600) / 60);
    const s = Math.floor(safe % 60);
    const cs = Math.round((safe - Math.floor(safe)) * 100);
    const csSafe = cs >= 100 ? 99 : cs;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(csSafe).padStart(2, '0')}`;
  };
  const clean = (text) => String(text || '').replace(/[{}]/g, '').replace(/\r?\n/g, ' ').replace(/\\/g, '/').trim();
  const white = '&H00FFFFFF&';
  const yellow = '&H0000E5FF&';
  const duration = Math.max(1, clipEnd - clipStart);

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Caption,Archivo Black,78,&H00FFFFFF,&H0000E5FF,&H00000000,&H99000000,0,0,0,0,100,100,0,0,1,6,3,2,70,70,330,1',
    'Style: Hook,Anton,106,&H00FFFFFF,&H0000E5FF,&H00000000,&HAA000000,0,0,0,0,100,100,0,0,1,7,4,8,60,60,142,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const inRange = wordsInRange(words, clipStart, clipEnd);
  // Group words into short, readable karaoke chunks.
  const chunks = [];
  let current = [];
  const flush = () => {
    if (current.length) chunks.push(current);
    current = [];
  };
  for (let i = 0; i < inRange.length; i += 1) {
    const w = inRange[i];
    const prev = current[current.length - 1];
    const longPause = prev && w.start - prev.end > 0.65;
    const sentenceBreak = prev && /[.!?]$/.test(prev.text);
    const chars = current.reduce((sum, x) => sum + x.text.length + 1, 0) + w.text.length;
    if (current.length >= 3 || chars > 17 || longPause || sentenceBreak) flush();
    current.push(w);
  }
  flush();

  chunks.forEach((chunk, chunkIndex) => {
    const nextChunkStart = chunks[chunkIndex + 1]?.[0]?.start;
    const chunkStart = Math.max(0, chunk[0].start - clipStart);
    let chunkEnd = Math.max(chunk[chunk.length - 1].end - clipStart, chunkStart + 0.35);
    if (nextChunkStart !== undefined) chunkEnd = Math.min(chunkEnd, nextChunkStart - clipStart - 0.01);
    chunkEnd = Math.min(chunkEnd, duration);
    if (chunkEnd <= chunkStart) return;

    const start = chunkStart;
    for (let i = 0; i < chunk.length; i += 1) {
      const w = chunk[i];
      const wStart = Math.max(start, w.start - clipStart);
      let wEnd = i + 1 < chunk.length ? chunk[i + 1].start - clipStart - 0.01 : chunkEnd;
      wEnd = Math.min(Math.max(wEnd, wStart + 0.1), chunkEnd);
      if (wEnd <= wStart) continue;
      const before = chunk.slice(0, i).map((x) => clean(x.text).toUpperCase()).join(' ');
      const active = clean(w.text).toUpperCase();
      const after = chunk.slice(i + 1).map((x) => clean(x.text).toUpperCase()).join(' ');
      const text = `${before ? before + ' ' : ''}{\\c${yellow}}${active}{\\c${white}}${after ? ' ' + after : ''}`;
      lines.push(`Dialogue: 0,${toAssTime(wStart)},${toAssTime(wEnd)},Caption,,0,0,0,,${text}`);
    }
  });

  const hook = clean(hookText).toUpperCase();
  if (config.showHook && hook) {
    const hookEnd = Math.min(duration, 3.4);
    const wrapped = wrapHook(hook, 15, 2);
    const words2 = wrapped.split('\\N').join(' ').split(/\s+/);
    const first = words2[0] ? clean(words2[0]) : '';
    const rest = wrapped.replace(first, '').replace(/^\\N/, '').trim();
    const hookText2 = `{\\fad(100,140)\\fscx76\\fscy76\\t(0,170,\\fscx104\\fscy104)\\t(170,310,\\fscx100\\fscy100)}{\\c${yellow}}${first}{\\c${white}}${rest ? (rest.startsWith('\\N') ? rest : ' ' + rest) : ''}`;
    lines.push(`Dialogue: 1,${toAssTime(0.04)},${toAssTime(hookEnd)},Hook,,0,0,0,,${hookText2}`);
  }

  return lines.join('\n');
}
