import { db } from './db.js';
import { scheduleCloudSync } from './cloud.js';
import { encryptSecret, decryptSecret } from './secrets.js';
import { isValidTimeZone, normalizeTime } from './time.js';

export const DEFAULT_CONFIG = {
  niche: 'discipline and consistency',
  queries: [
    'motivational podcast mindset discipline',
    'motivational speech never give up',
    'self improvement podcast morning routine',
    'motivational speech consistency habits',
    'success mindset podcast inspiration',
  ].join('\n'),
  channels: '',
  sourceLinks: '',
  clipMin: 20,
  clipMax: 40,
  captionLanguage: 'en',
  hookWords: '',
  burnCaptions: true,
  showHook: true,
  zoomEffect: true,
  colorEffect: true,
  flashEffect: true,
  zoomIntensity: 'medium',
  captionCta: 'Save this for the day you need it.',
  hashtags: '#motivation #discipline #mindset #success #selfimprovement #consistency',
  scheduleEnabled: false,
  dailyPostCount: 50,
  productionIntervalMinutes: 15,
  continuousProduction: true,
  reserveTarget: 30,
  telegramChannels: '',
  scheduleTimes: ['09:00', '12:00', '13:00'],
  timezone: 'UTC',
  autoPublish: false,
  publicBaseUrl: '',
  publishProvider: 'meta',
  igHost: 'instagram',
  igUserId: '',
  igAccessTokenEnc: '',
  uploadPostUser: '',
  uploadPostApiKeyEnc: '',
  shareToFeed: true,
  rightsConfirmed: false,
  addCredit: true,
  backgroundMusic: true,
  ytCookiesEnc: '',
  proxyUrl: '',
};

const SECRET_FIELDS = ['igAccessTokenEnc', 'uploadPostApiKeyEnc', 'ytCookiesEnc'];

export function getConfig() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('config');
  let stored = {};
  if (row) {
    try {
      stored = JSON.parse(row.value);
    } catch {
      stored = {};
    }
  }
  return { ...DEFAULT_CONFIG, ...stored };
}

export function saveConfig(config) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES ('config', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(JSON.stringify(config));
  scheduleCloudSync();
  return config;
}

// Cookies can come from an environment variable so they survive restarts on hosts without a disk.
// YT_COOKIES_B64 holds base64 of the cookies.txt file. YT_COOKIES (or YOUTUBE_COOKIES) holds the raw file text or base64.
export function envYtCookies() {
  const b64 = String(process.env.YT_COOKIES_B64 || '').trim();
  if (b64) {
    try {
      return Buffer.from(b64, 'base64').toString('utf8');
    } catch {
      // Fall through to the raw value.
    }
  }
  const raw = String(process.env.YT_COOKIES || process.env.YOUTUBE_COOKIES || '');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  // Base64 text has no tabs or cookie header lines. Decode it only in that case.
  if (!/[\t\r\n]/.test(trimmed) && /^[A-Za-z0-9+/=]+$/.test(trimmed) && trimmed.length > 80) {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      if (/[\t\r\n]/.test(decoded)) return decoded;
    } catch {
      // Fall through to the raw value.
    }
  }
  return raw;
}

export function envProxyUrl() {
  return String(process.env.YT_PROXY || process.env.PROXY_URL || '').trim();
}

export function getSecrets(config = getConfig()) {
  return {
    igAccessToken: decryptSecret(config.igAccessTokenEnc),
    uploadPostApiKey: decryptSecret(config.uploadPostApiKeyEnc),
    ytCookies: decryptSecret(config.ytCookiesEnc) || envYtCookies(),
  };
}

export function configReadiness(config = getConfig(), runtimeBaseUrl = '') {
  const runtimeBase = String(runtimeBaseUrl || '').replace(/\/+$/, '');
  const publicBaseUrl = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || runtimeBase || config.publicBaseUrl || '').replace(/\/+$/, '');
  const checks = {
    instagram: config.publishProvider === 'uploadpost'
      ? Boolean(config.uploadPostUser && config.uploadPostApiKeyEnc)
      : Boolean(config.igUserId && config.igAccessTokenEnc),
    publicUrl: /^https:\/\//i.test(publicBaseUrl),
    rights: Boolean(config.rightsConfirmed),
    schedule: Boolean(config.scheduleEnabled && Array.isArray(config.scheduleTimes) && config.scheduleTimes.length > 0),
  };
  checks.canPublish = checks.instagram && checks.publicUrl && checks.rights;
  checks.canAutoPost = checks.canPublish && config.autoPublish;
  return { checks, publicBaseUrl };
}

export function parseSourceLinks(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\/\S+$/i.test(line));
}

// Take the first link from the saved list and remove it, so each run uses one link.
export function takeNextSourceLink() {
  const config = getConfig();
  const links = parseSourceLinks(config.sourceLinks);
  if (!links.length) return null;
  const [next, ...rest] = links;
  saveConfig({ ...config, sourceLinks: rest.join('\n') });
  return next;
}

export function publicConfig(config = getConfig()) {
  const output = {};
  for (const [key, value] of Object.entries(config)) {
    if (SECRET_FIELDS.includes(key)) continue;
    output[key] = value;
  }
  output.hasIgToken = Boolean(config.igAccessTokenEnc);
  output.hasUploadPostKey = Boolean(config.uploadPostApiKeyEnc);
  output.hasYtCookies = Boolean(config.ytCookiesEnc || envYtCookies());
  output.hasProxy = Boolean(config.proxyUrl || envProxyUrl());
  return output;
}

export function applyConfigPatch(patch, base = getConfig()) {
  const next = { ...base };
  const errors = [];
  const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);

  const stringFields = ['niche', 'queries', 'channels', 'sourceLinks', 'captionLanguage', 'hookWords', 'captionCta', 'hashtags', 'zoomIntensity', 'publishProvider', 'igHost', 'igUserId', 'uploadPostUser', 'timezone', 'telegramChannels'];
  for (const key of stringFields) {
    if (!has(key)) continue;
    if (typeof patch[key] !== 'string') {
      errors.push(`${key} must be text.`);
      continue;
    }
    next[key] = patch[key].trim();
  }

  const boolFields = ['burnCaptions', 'showHook', 'zoomEffect', 'colorEffect', 'flashEffect', 'scheduleEnabled', 'autoPublish', 'shareToFeed', 'rightsConfirmed', 'addCredit', 'continuousProduction', 'backgroundMusic'];
  for (const key of boolFields) {
    if (has(key) && typeof patch[key] === 'boolean') next[key] = patch[key];
  }

  if (has('clipMin') || has('clipMax')) {
    const min = Number(has('clipMin') ? patch.clipMin : next.clipMin);
    const max = Number(has('clipMax') ? patch.clipMax : next.clipMax);
    if (!Number.isFinite(min) || !Number.isFinite(max) || min < 12 || max > 60 || min > max) {
      errors.push('Clip length must be between 12 and 60 seconds, and the minimum cannot be larger than the maximum.');
    } else {
      next.clipMin = Math.round(min);
      next.clipMax = Math.round(max);
    }
  }

  if (has('dailyPostCount')) {
    const count = Number(patch.dailyPostCount);
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      errors.push('Videos per day must be a whole number from 1 to 50.');
    } else {
      next.dailyPostCount = count;
    }
  }

  if (has('reserveTarget')) {
    const target = Number(patch.reserveTarget);
    if (!Number.isInteger(target) || target < 1 || target > 100) {
      errors.push('Reserve size must be a whole number from 1 to 100.');
    } else {
      next.reserveTarget = target;
    }
  }

  if (has('productionIntervalMinutes')) {
    const minutes = Number(patch.productionIntervalMinutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 120) {
      errors.push('Production interval must be a whole number from 5 to 120 minutes.');
    } else {
      next.productionIntervalMinutes = minutes;
    }
  }

  if (has('sourceLinks')) {
    const bad = String(next.sourceLinks || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^https?:\/\/\S+$/i.test(line));
    if (bad.length) errors.push('Each video link must start with http:// or https://.');
  }

  if (has('zoomIntensity') && !['subtle', 'medium', 'strong'].includes(next.zoomIntensity)) {
    errors.push('Zoom intensity is not valid.');
  }
  if (has('publishProvider') && !['meta', 'uploadpost'].includes(next.publishProvider)) {
    errors.push('Instagram connection method is not valid.');
  }
  if (has('igHost') && !['instagram', 'facebook'].includes(next.igHost)) {
    errors.push('Instagram login type is not valid.');
  }
  if (has('captionLanguage') && !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(next.captionLanguage)) {
    errors.push('Caption language code is not valid. Use a code like en, es, pt, or fr.');
  }

  if (has('scheduleTimes')) {
    const raw = Array.isArray(patch.scheduleTimes) ? patch.scheduleTimes : String(patch.scheduleTimes || '').split(',');
    const times = [...new Set(raw.map(normalizeTime).filter(Boolean))].sort();
    if (times.length === 0) errors.push('Add at least one post time.');
    if (times.length > 8) errors.push('Use no more than 8 post times per day.');
    next.scheduleTimes = times;
  }

  if (has('timezone')) {
    if (!isValidTimeZone(next.timezone)) errors.push('Time zone is not valid.');
  }

  if (has('publicBaseUrl')) {
    next.publicBaseUrl = String(patch.publicBaseUrl || '').trim().replace(/\/+$/, '');
    if (next.publicBaseUrl && !/^https?:\/\/[^\s/]+/i.test(next.publicBaseUrl)) errors.push('Public URL must start with http:// or https://.');
  }
  if (has('proxyUrl')) {
    next.proxyUrl = String(patch.proxyUrl || '').trim();
    if (next.proxyUrl && !/^(https?|socks5h?):\/\/[^\s/]+/i.test(next.proxyUrl)) errors.push('Proxy URL must start with http://, https://, socks5://, or socks5h://.');
  }
  if (has('hashtags') && next.hashtags && !next.hashtags.includes('#')) {
    errors.push('Hashtags must include the # symbol.');
  }

  // Secrets: blank means "keep the saved value".
  if (has('igAccessToken') && typeof patch.igAccessToken === 'string' && patch.igAccessToken.trim()) {
    next.igAccessTokenEnc = encryptSecret(patch.igAccessToken.trim());
  }
  if (has('clearIgAccessToken') && patch.clearIgAccessToken === true) next.igAccessTokenEnc = '';
  if (has('uploadPostApiKey') && typeof patch.uploadPostApiKey === 'string' && patch.uploadPostApiKey.trim()) {
    next.uploadPostApiKeyEnc = encryptSecret(patch.uploadPostApiKey.trim());
  }
  if (has('clearUploadPostApiKey') && patch.clearUploadPostApiKey === true) next.uploadPostApiKeyEnc = '';
  if (has('ytCookies') && typeof patch.ytCookies === 'string' && patch.ytCookies.trim()) {
    next.ytCookiesEnc = encryptSecret(patch.ytCookies.trim());
  }
  if (has('clearYtCookies') && patch.clearYtCookies === true) next.ytCookiesEnc = '';
  if (has('disconnectInstagram') && patch.disconnectInstagram === true) {
    next.igUserId = '';
    next.igAccessTokenEnc = '';
    next.uploadPostUser = '';
    next.uploadPostApiKeyEnc = '';
    next.autoPublish = false;
  }

  // Pick the connection method from the keys the user filled, so there is no extra choice.
  if (!has('publishProvider')) {
    const enteredMeta = (has('igAccessToken') && typeof patch.igAccessToken === 'string' && patch.igAccessToken.trim()) || patch.clearIgAccessToken === true;
    const enteredUploadPost = (has('uploadPostApiKey') && typeof patch.uploadPostApiKey === 'string' && patch.uploadPostApiKey.trim()) || patch.clearUploadPostApiKey === true;
    const hasMeta = Boolean(next.igUserId && next.igAccessTokenEnc);
    const hasUploadPost = Boolean(next.uploadPostUser && next.uploadPostApiKeyEnc);
    if (enteredUploadPost && !enteredMeta) next.publishProvider = 'uploadpost';
    else if (enteredMeta && !enteredUploadPost) next.publishProvider = 'meta';
    else if (hasUploadPost && !hasMeta) next.publishProvider = 'uploadpost';
    else if (hasMeta) next.publishProvider = 'meta';
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, config: next };
}
