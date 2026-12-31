import { db, addLog } from '../db.js';
import { searchYouTube, searchChannel } from './ytdlp.js';
import { containsUnsafeContent } from './safety.js';

function parseYoutubeId(url) {
  const m = /(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{6,})/.exec(String(url || ''));
  return m ? m[1] : null;
}

function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

async function fetchManualTitle(url) {
  if (!/youtube\.com|youtu\.be/i.test(url)) return '';
  try {
    const response = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return '';
    const data = await response.json();
    return { title: data.title || '', channel: data.author_name || '' };
  } catch {
    return { title: '', channel: '' };
  }
}

export async function discoverCandidates(job, config, secrets) {
  if (job.source_url) {
    const extra = await fetchManualTitle(job.source_url);
    const isDirectMedia = /\.(mp4|mov|m4v|webm)(\?|$)/i.test(job.source_url);
    return {
      candidates: [{
        id: parseYoutubeId(job.source_url) || `manual-${job.id}`,
        url: job.source_url,
        downloadUrl: isDirectMedia ? job.source_url : null,
        title: extra?.title || 'Manual video',
        channel: extra?.channel || (isDirectMedia ? 'Uploaded link' : ''),
        duration: 0,
        viewCount: 0,
        query: 'manual',
      }],
      searchErrors: [],
    };
  }

  const queries = String(config.queries || '')
    .split('\n')
    .map((q) => q.trim())
    .filter(Boolean)
    .slice(0, 8);
  if (!queries.length) queries.push(`${config.niche || 'motivation'} motivational speech`);
  const channels = String(config.channels || '')
    .split('\n')
    .map((c) => c.trim())
    .filter((c) => /^https?:\/\//i.test(c))
    .slice(0, 5);

  const found = new Map();
  const errors = [];
  addLog(job.id, 'info', `Searching YouTube for “${queries.slice(0, 2).join('”, “')}”${queries.length > 2 ? ` and ${queries.length - 2} more` : ''}.`);

  for (const query of queries) {
    try {
      const results = await searchYouTube(query, 6, config, secrets);
      for (const item of results) {
        if (!item.id || !item.title) continue;
        if (containsUnsafeContent(item.title, item.channel)) continue;
        if (item.duration && (item.duration < 45 || item.duration > 2700)) continue;
        if (!found.has(item.id)) found.set(item.id, { ...item, id: item.id, url: `https://www.youtube.com/watch?v=${item.id}` });
      }
    } catch (error) {
      errors.push(`${query}: ${error.message}`);
    }
  }
  for (const channelUrl of channels) {
    try {
      const results = await searchChannel(channelUrl, 12, config, secrets);
      for (const item of results) {
        if (!item.id || !item.title) continue;
        if (containsUnsafeContent(item.title, item.channel)) continue;
        if (item.duration && (item.duration < 45 || item.duration > 2700)) continue;
        if (!found.has(item.id)) found.set(item.id, { ...item, id: item.id, url: `https://www.youtube.com/watch?v=${item.id}` });
      }
    } catch (error) {
      errors.push(`${channelUrl}: ${error.message}`);
    }
  }

  if (!found.size) {
    throw new Error(errors.length ? `YouTube search failed. ${errors[0]}` : 'No suitable motivational videos were found. Try broader search phrases in Settings.');
  }

  const cutoff = new Date(Date.now() - 14 * 86400000).toISOString();
  const recentRows = db.prepare('SELECT source_id FROM jobs WHERE source_id IS NOT NULL AND status != ? AND created_at >= ?').all('failed', cutoff);
  const recent = new Set(recentRows.map((r) => r.source_id));

  const rank = (item) => {
    let score = Math.log10((item.viewCount || 0) + 10) * 0.85;
    const d = item.duration || 0;
    if (d >= 120 && d <= 900) score += 1.4;
    else if (d > 900 && d <= 1800) score += 0.8;
    else if (d > 1800) score -= 0.4;
    const text = `${item.title || ''} ${item.channel || ''}`.toLowerCase();
    if (/\b(podcast|speech|mindset|discipline|consistency|habits?|inspiration)\b/.test(text)) score += 1.2;
    if (/\b(music|song|remix|lyrics|gaming|gameplay)\b/.test(text)) score -= 2;
    score += (hashString(`${item.id}|${new Date().toISOString().slice(0, 10)}`) % 1000) / 1000 * 2.2;
    return score;
  };

  const all = [...found.values()].sort((a, b) => rank(b) - rank(a));
  const fresh = all.filter((item) => !recent.has(item.id));
  return { candidates: fresh.length ? fresh : all, searchErrors: errors };
}

// Public Telegram channels. Their web preview shows direct video links, so no
// keys are needed and cloud servers are not blocked. Add channels in Settings.
function telegramChannelName(line) {
  const text = String(line || '').trim();
  if (!text) return '';
  const match = /(?:https?:\/\/)?(?:www\.)?t\.me\/(?:s\/)?([A-Za-z0-9_]{3,64})\/?$/i.exec(text)
    || /^@?([A-Za-z0-9_]{3,64})$/.exec(text);
  return match ? match[1] : '';
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

function parseClockDuration(text) {
  const parts = String(text || '').trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((seconds, part) => seconds * 60 + part, 0);
}

export async function discoverTelegramCandidates(config) {
  const channels = [];
  for (const line of String(config?.telegramChannels || '').split(/\r?\n/)) {
    const name = telegramChannelName(line);
    if (name && !channels.includes(name)) channels.push(name);
    if (channels.length >= 10) break;
  }
  if (!channels.length) return [];

  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
  const usedRows = db.prepare("SELECT source_id FROM jobs WHERE source_id LIKE 'tg-%' AND created_at >= ?").all(cutoff);
  const used = new Set(usedRows.map((row) => row.source_id));
  const candidates = [];

  for (const channel of channels) {
    if (candidates.length >= 8) break;
    let html = '';
    try {
      const response = await fetch(`https://t.me/s/${encodeURIComponent(channel)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36' },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) continue;
      html = await response.text();
    } catch {
      continue;
    }
    for (const part of html.split('data-post="').slice(1)) {
      if (candidates.length >= 8) break;
      const post = part.slice(0, part.indexOf('"'));
      if (!post) continue;
      const video = /<video[^>]+src="([^"]+)"/.exec(part);
      if (!video) continue;
      const dur = /tgme_widget_message_video_duration[^>]*>([^<]+)</.exec(part);
      const seconds = dur ? parseClockDuration(dur[1]) : 0;
      if (seconds && (seconds < 45 || seconds > 1800)) continue;
      const textMatch = /class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(part);
      const text = textMatch
        ? decodeEntities(textMatch[1].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
        : '';
      if (containsUnsafeContent(text, channel)) continue;
      const msgId = post.split('/').pop();
      const sourceId = `tg-${channel}-${msgId}`;
      if (used.has(sourceId)) continue;
      used.add(sourceId);
      candidates.push({
        id: sourceId,
        url: `https://t.me/${post}`,
        downloadUrl: decodeEntities(video[1]),
        title: (text.slice(0, 100) || `Telegram video from @${channel}`),
        channel: `Telegram @${channel}`,
        duration: seconds,
        viewCount: 0,
        query: 'telegram',
      });
    }
  }
  return candidates;
}

// Free public library fallback. Archive.org allows direct downloads from cloud servers
// and needs no keys, so the schedule still makes Reels when YouTube blocks this server.
async function fetchArchiveJson(url, timeoutMs = 20000) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'ReelPilot/1.0 (video finder)' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Archive.org answered HTTP ${response.status}.`);
  return response.json();
}

function parseLength(value) {
  if (typeof value === 'number') return value;
  const text = String(value ?? '').trim();
  if (!text) return 0;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const parts = text.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((seconds, part) => seconds * 60 + part, 0);
}

function pickArchiveVideoFile(meta) {
  const files = Array.isArray(meta?.files) ? meta.files : [];
  let best = null;
  for (const file of files) {
    const name = String(file.name || '');
    if (!/\.(mp4|m4v|mov|webm)$/i.test(name)) continue;
    if (file.private === 'true') continue;
    const size = Number(file.size) || 0;
    if (size && (size < 1 * 1024 * 1024 || size > 160 * 1024 * 1024)) continue;
    const length = parseLength(file.length);
    if (length && (length < 60 || length > 3000)) continue;
    const format = String(file.format || '').toLowerCase();
    let score = 0;
    if (/\.mp4$/i.test(name)) score += 3;
    if (/mpeg4|h\.?264/.test(format)) score += 2;
    if (/512kb|64kb|ogg|h\.?263/.test(format)) score -= 2;
    const height = Number(file.height) || 0;
    if (height > 0 && height < 720) continue;
    if (height >= 1080) score += 3;
    else if (height >= 720) score += 2;
    if (length >= 90 && length <= 900) score += 1;
    // A smaller file downloads faster on a slow server.
    if (size && size <= 60 * 1024 * 1024) score += 2;
    else if (size && size <= 120 * 1024 * 1024) score += 1;
    if (!best || score > best.score) best = { file, score, length, size };
  }
  return best;
}

export async function discoverFallbackCandidates(job, config) {
  const queries = [
    'mediatype:movies AND (title:(motivational OR motivation OR inspiration OR mindset) OR subject:(motivational OR motivation OR inspiration))',
    'mediatype:movies AND (title:(speech OR speeches OR "never give up" OR discipline OR success) OR subject:(speech OR motivation))',
    'mediatype:movies AND (title:(inspirational OR inspire OR confidence OR purpose) OR subject:(inspiration OR motivational))',
  ];

  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
  const usedRows = db.prepare("SELECT source_id FROM jobs WHERE source_id LIKE 'ia-%' AND created_at >= ?").all(cutoff);
  const used = new Set(usedRows.map((row) => row.source_id));
  const candidates = [];
  const seen = new Set();

  const niche = String(config?.niche || '').toLowerCase();
  const nicheReligious = /\b(islamic|islam|quran|bible|christian|sermon|prayer|allah)\b/.test(niche);
  const relevance = (text) => {
    const value = String(text || '');
    let score = 0;
    if (/\b(motivational|motivation|inspirational|inspiration|inspire)\b/i.test(value)) score += 3;
    if (/\b(speech|speeches|mindset|never give up|self[- ]improve(ment)?|confidence|purpose|success)\b/i.test(value)) score += 2;
    if (/\b(classroom|training film|instructional|lecture)\b/i.test(value)) score -= 4;
    if (/\b(islamic|islam|quran|bible|christian|sermon|prayer|allah)\b/i.test(value) && !nicheReligious) score -= 8;
    return score;
  };

  for (const query of queries) {
    if (candidates.length >= 10) break;
    for (let page = 1; page <= 2; page += 1) {
      if (candidates.length >= 10) break;
      const params = new URLSearchParams();
      params.set('q', query);
      for (const field of ['identifier', 'title', 'downloads']) params.append('fl[]', field);
      params.set('rows', '50');
      params.set('page', String(page));
      params.set('output', 'json');
      params.set('sort[]', 'downloads desc');
      let data;
      try {
        data = await fetchArchiveJson(`https://archive.org/advancedsearch.php?${params.toString()}`);
      } catch {
        continue;
      }
      const docs = Array.isArray(data?.response?.docs) ? data.response.docs : [];
      if (!docs.length) break;

      for (const doc of docs) {
        if (candidates.length >= 10) break;
        const identifier = String(doc.identifier || '');
        if (!identifier || seen.has(identifier)) continue;
        seen.add(identifier);
        let meta;
        try {
          meta = await fetchArchiveJson(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
        } catch {
          continue;
        }
        const picked = pickArchiveVideoFile(meta);
        if (!picked) continue;
        const title = String(meta?.metadata?.title || doc.title || 'Motivational video').slice(0, 140);
        const description = String(meta?.metadata?.description || '').slice(0, 600);
        const score = relevance(`${title} ${description}`);
        if (score < 2) continue;
        if (containsUnsafeContent(title, description, identifier)) continue;
        const sourceId = `ia-${identifier}-${hashString(picked.file.name) % 10000}`;
        if (used.has(sourceId)) continue;
        const creatorRaw = meta?.metadata?.creator || meta?.metadata?.uploader || 'Archive.org';
        const creator = Array.isArray(creatorRaw) ? creatorRaw.join(', ') : String(creatorRaw);
        const files = Array.isArray(meta?.files) ? meta.files : [];
        const captionFile = files.find((f) => /\.(vtt|srt)$/i.test(String(f.name || '')) && (Number(f.size) || 0) < 3 * 1024 * 1024);
        const baseDownload = `https://archive.org/download/${encodeURIComponent(identifier)}`;
        candidates.push({
          id: sourceId,
          url: `https://archive.org/details/${encodeURIComponent(identifier)}`,
          downloadUrl: `${baseDownload}/${encodeURIComponent(picked.file.name)}`,
          subtitleUrl: captionFile ? `${baseDownload}/${encodeURIComponent(captionFile.name)}` : null,
          title,
          channel: creator.slice(0, 90),
          duration: picked.length || parseLength(meta?.metadata?.length) || 0,
          viewCount: Number(doc.downloads) || 0,
          query: 'archive.org',
          archiveScore: score,
        });
      }
    }
  }

  candidates.sort((a, b) => (b.archiveScore - a.archiveScore)
    || (Math.log10((b.viewCount || 0) + 10) - Math.log10((a.viewCount || 0) + 10))
    || ((hashString(`${a.id}|${new Date().toISOString().slice(0, 10)}`) % 1000) - (hashString(`${b.id}|${new Date().toISOString().slice(0, 10)}`) % 1000)));
  return candidates;
}
