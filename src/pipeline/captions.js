function sentenceCase(text) {
  const clean = String(text || '').trim().replace(/\s+/g, ' ');
  if (!clean) return '';
  const lower = clean.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function trimAtWord(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > 40 ? lastSpace : maxChars).replace(/[.,;:!?\s]+$/, '')}…`;
}

function finishSentence(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  return /[.!?…]$/.test(clean) ? clean : `${clean}.`;
}

export function buildPostCaption({ hookText, transcriptExcerpt, source, config }) {
  const hook = finishSentence(sentenceCase(String(hookText || '').toLowerCase()));
  const excerpt = trimAtWord(transcriptExcerpt, 210);
  let quote = '';
  if (excerpt && excerpt.split(/\s+/).length >= 7) {
    quote = `“${excerpt.replace(/[“”"]/g, '').replace(/[.,;:!?\s]+$/, '')}”`;
  }
  const cta = config.captionCta ? finishSentence(config.captionCta) : '';
  const hashtags = String(config.hashtags || '')
    .split(/\s+/)
    .map((tag) => (tag.startsWith('#') ? tag : `#${tag}`))
    .filter((tag) => tag.length > 1)
    .slice(0, 12)
    .join(' ');
  let credit = '';
  if (config.addCredit && source?.channel) {
    const label = String(config.captionLanguage || '').toLowerCase().startsWith('uz') ? 'Manba' : 'Credit';
    const link = source.url && /^https?:\/\//i.test(source.url) ? ` — ${source.url}` : '';
    credit = `${label}: ${source.channel}${link}`;
  }
  const blocks = [hook, quote, cta, hashtags, credit].filter(Boolean);
  let caption = blocks.join('\n\n');
  if (caption.length > 2200) caption = `${caption.slice(0, 2190).replace(/\s+\S*$/, '')}…`;
  return caption;
}
