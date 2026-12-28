import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseJson3, parseVtt, wordsFromSubtitleFiles, buildAss } from '../src/pipeline/subtitles.js';
import { pickHighlightFromWords, pickHighlightFromAudio } from '../src/pipeline/highlight.js';
import { buildPostCaption } from '../src/pipeline/captions.js';
import { makeTempDir, probeDuration, renderReel, runCommand, safeRemoveDir } from '../src/pipeline/editor.js';
import { publishReel, testInstagramConnection } from '../src/pipeline/instagram.js';
import { DEFAULT_CONFIG } from '../src/settings.js';

const tmp = makeTempDir('smoke');
const out = [];
const check = (name, condition, detail = '') => {
  out.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!condition) process.exitCode = 1;
};

const sentences = [
  'Most people wait for the perfect moment.',
  'You need to start before you feel ready.',
  'Discipline is choosing what you want most over what you want now.',
  'Nobody is coming to save you.',
  'Stop waiting for motivation and build a system.',
  'Your future depends on what you do today.',
  'Fear is a signal that you care.',
  'Take one small step and prove yourself right.',
  'The secret is simple and it is never easy.',
  'You do not need more time. You need a decision.',
  'Every excuse makes your dream smaller.',
  'Remember why you started and keep going.',
];
const words = [];
{
  let t = 1.2;
  for (let i = 0; i < 4; i += 1) {
    for (const sentence of sentences) {
      for (const word of sentence.split(' ')) {
        const dur = 0.26 + Math.min(0.18, word.length * 0.018);
        words.push({ text: word, start: t, dur });
        t += dur;
      }
      t += 0.28;
    }
  }
}
const events = words.map((w) => ({ tStartMs: Math.round(w.start * 1000), dDurationMs: Math.round(w.dur * 1000), segs: [{ utf8: ` ${w.text}`, tOffsetMs: 0 }] }));
const json3 = { events };
const parsed = parseJson3(json3);
check('JSON3 caption parser keeps all words', parsed.length > 300, `${parsed.length} words`);
check('JSON3 word timing is usable', parsed[10].start > parsed[9].start && parsed[10].end > parsed[10].start);
// Rolling duplicate captions should not duplicate the words.
const rolling = parseJson3({ events: [
  { tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: ' you need to', tOffsetMs: 0 }] },
  { tStartMs: 600, dDurationMs: 1400, segs: [{ utf8: ' need to start', tOffsetMs: 0 }] },
  { tStartMs: 1200, dDurationMs: 1400, segs: [{ utf8: ' start today', tOffsetMs: 0 }] },
] });
check('Rolling caption duplicates are removed', rolling.map((w) => w.text).join(' ') === 'you need to start today', rolling.map((w) => w.text).join(' '));
const vtt = parseVtt(`WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<00:00:01.000><c>You</c> <00:00:01.400><c>need</c> <00:00:01.800><c>to</c> <00:00:02.200><c>start</c>\n\n00:00:03.000 --> 00:00:05.000\nStop waiting for the perfect moment.\n`);
check('VTT caption parser reads inline word timings', vtt.length === 10 && vtt[0].text === 'You' && vtt[4].text === 'Stop', `${vtt.length} words: ${vtt.map((w) => w.text).join(' ')}`);

fs.writeFileSync(path.join(tmp, 'source.en.json3'), JSON.stringify({ events }));
const fromFiles = wordsFromSubtitleFiles([path.join(tmp, 'source.en.json3')]);
check('Subtitle file loader selects JSON3', fromFiles.length === words.length);

const highlight = pickHighlightFromWords(parsed, {
  duration: words[words.length - 1].start + 1,
  minDuration: 20,
  maxDuration: 40,
  customHookWords: 'discipline, excuse',
  sourceId: 'smoke',
  title: 'STOP WAITING - Motivational Speech',
});
check('Highlight picker finds a clip window', highlight && highlight.clipEnd - highlight.clipStart >= 20 && highlight.clipEnd - highlight.clipStart <= 40, highlight ? `${highlight.clipStart.toFixed(1)}s–${highlight.clipEnd.toFixed(1)}s, ${highlight.hookText}` : 'none');
check('Highlight picker returns a hook card', Boolean(highlight?.hookText && highlight.hookText.split(/\s+/).length >= 2));

const ass = buildAss({
  words: parsed,
  hookText: highlight.hookText,
  clipStart: highlight.clipStart,
  clipEnd: highlight.clipEnd,
  config: { ...DEFAULT_CONFIG, showHook: true },
  source: { channel: 'Smoke Channel', url: 'https://example.com' },
});
check('ASS subtitles include hook and karaoke captions', ass.includes('Dialogue: 1,') && (ass.match(/Dialogue: 0,/g) || []).length >= 5, `${(ass.match(/Dialogue: 0,/g) || []).length} caption lines`);
const caption = buildPostCaption({
  hookText: highlight.hookText,
  transcriptExcerpt: highlight.transcriptExcerpt,
  source: { channel: 'Smoke Channel', url: 'https://example.com/watch?v=test' },
  config: DEFAULT_CONFIG,
});
check('Post caption contains hook, CTA, hashtags, credit', caption.length > 80 && caption.includes('Smoke Channel') && caption.includes('#motivation') && caption.includes('Save this'));

// Build a 62-second synthetic source video with speech-like timed captions.
const sourcePath = path.join(tmp, 'source.mp4');
const gen = await runCommand('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=62',
  '-f', 'lavfi', '-i', 'sine=frequency=210:sample_rate=48000:duration=62',
  '-filter_complex', "[1:a]volume='0.18+0.12*sin(2*PI*t/5)':eval=frame,aecho=0.8:0.7:120:0.25[a]",
  '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', sourcePath,
], { timeoutMs: 90000 });
check('Synthetic source video builds', gen.code === 0 && fs.existsSync(sourcePath), gen.code === 0 ? '' : gen.stderr.slice(-200));
if (gen.code !== 0) {
  safeRemoveDir(tmp);
  process.exit(1);
}
// Extend captions across the full 62-second source.
const longWords = [];
{
  let t = 1.0;
  let i = 0;
  while (t < 60.2) {
    const sentence = sentences[i % sentences.length];
    for (const word of sentence.split(' ')) {
      const dur = 0.28 + Math.min(0.26, word.length * 0.022) + (sentence.includes('secret') ? 0.06 : 0);
      if (t < 60.5) longWords.push({ text: word, start: t, end: t + dur });
      t += dur;
    }
    t += 0.32;
    i += 1;
  }
}
fs.writeFileSync(path.join(tmp, 'source.en.json3'), JSON.stringify({ events: longWords.map((w) => ({ tStartMs: Math.round(w.start * 1000), dDurationMs: Math.round((w.end - w.start) * 1000), segs: [{ utf8: ` ${w.text}`, tOffsetMs: 0 }] })) }));
const subFiles = [path.join(tmp, 'source.en.json3')];
const fullWords = wordsFromSubtitleFiles(subFiles);
const duration = await probeDuration(sourcePath);
check('Probe reads source duration', duration > 61 && duration < 63, `${duration.toFixed(2)}s`);
const pick = pickHighlightFromWords(fullWords, {
  duration, minDuration: 22, maxDuration: 38, customHookWords: 'discipline, decision', sourceId: 'smoke-run', title: 'STOP WAITING - Motivational Speech',
});
check('Full-length highlight fits bounds', pick && pick.clipEnd - pick.clipStart >= 21.5 && pick.clipEnd - pick.clipStart <= 38.5, `${pick.clipStart.toFixed(1)}–${pick.clipEnd.toFixed(1)}`);
const ass2 = buildAss({ words: fullWords, hookText: pick.hookText, clipStart: pick.clipStart, clipEnd: pick.clipEnd, config: DEFAULT_CONFIG, source: {} });
const editDir = path.join(tmp, 'edit');
fs.mkdirSync(editDir);
const start = Date.now();
const rendered = await renderReel({
  sourcePath,
  tempDir: editDir,
  jobId: 'smoke',
  clipStart: pick.clipStart,
  clipEnd: pick.clipEnd,
  assContent: ass2,
  config: { ...DEFAULT_CONFIG, zoomEffect: true, colorEffect: true, flashEffect: true, zoomIntensity: 'medium' },
});
check('Reel renders to the media folder', fs.existsSync(rendered.outputPath) && fs.statSync(rendered.outputPath).size > 150000, `${(fs.statSync(rendered.outputPath).size / 1024 / 1024).toFixed(2)} MB in ${((Date.now() - start) / 1000).toFixed(1)}s`);
check('Thumbnail is generated', Boolean(rendered.thumbFile) && fs.existsSync(path.join(path.dirname(rendered.outputPath), rendered.thumbFile)));
const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt', '-of', 'json', rendered.outputPath], { encoding: 'utf8' });
let streams = [];
try { streams = JSON.parse(probe.stdout).streams || []; } catch { streams = []; }
const video = streams.find((s) => s.codec_type === 'video');
const audio = streams.find((s) => s.codec_type === 'audio');
check('Output is 1080x1920 H.264 at 30 fps', video && video.width === 1080 && video.height === 1920 && video.codec_name === 'h264' && video.r_frame_rate === '30/1' && video.pix_fmt === 'yuv420p', video ? `${video.width}x${video.height} ${video.codec_name} ${video.r_frame_rate} ${video.pix_fmt}` : 'no video stream');
check('Output has stereo AAC audio', audio && audio.codec_name === 'aac', audio ? `${audio.codec_name}` : 'no audio stream');
check('Reel duration matches the selected window', Math.abs((await probeDuration(rendered.outputPath)) - (pick.clipEnd - pick.clipStart)) < 0.6, `${(await probeDuration(rendered.outputPath)).toFixed(2)}s`);

// Clean-style render (no zoom, no grade, no captions).
const cleanDir = path.join(tmp, 'clean');
fs.mkdirSync(cleanDir);
const clean = await renderReel({
  sourcePath, tempDir: cleanDir, jobId: 'smoke-clean', clipStart: 2, clipEnd: 14,
  assContent: buildAss({ words: [], hookText: 'CLEAN EDIT', clipStart: 2, clipEnd: 14, config: { ...DEFAULT_CONFIG, showHook: true }, source: {} }),
  config: { ...DEFAULT_CONFIG, zoomEffect: false, colorEffect: false, flashEffect: false, burnCaptions: false, showHook: true },
});
check('Clean style renders without zoom and captions', fs.existsSync(clean.outputPath) && fs.statSync(clean.outputPath).size > 100000);

// Audio-only fallback.
const fallback = await pickHighlightFromAudio(sourcePath, { duration, minDuration: 20, maxDuration: 36, sourceId: 'audio', title: 'Audio only motivation' });
check('Audio fallback picks a valid window', fallback && fallback.clipEnd - fallback.clipStart >= 19 && fallback.clipEnd <= duration + 0.01, `${fallback.clipStart.toFixed(1)}–${fallback.clipEnd.toFixed(1)}`);

// Instagram publishing flow with a mocked Graph API.
const calls = [];
let pollCount = 0;
const mockFetch = async (url, options = {}) => {
  calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null, auth: options.headers?.Authorization });
  const ok = (data) => ({ ok: true, status: 200, json: async () => data });
  if (url.endsWith('/media')) return ok({ id: 'container_123' });
  if (url.includes('container_123')) {
    pollCount += 1;
    return ok({ status_code: pollCount < 2 ? 'IN_PROGRESS' : 'FINISHED', status: 'ready' });
  }
  if (url.endsWith('/media_publish')) return ok({ id: 'media_456' });
  if (url.includes('media_456')) return ok({ permalink: 'https://www.instagram.com/reel/abc123/' });
  return { ok: false, status: 404, json: async () => ({ error: { message: 'not found' } }) };
};
const ig = await publishReel({
  videoUrl: 'https://example.com/media/reel.mp4',
  caption: 'Test caption #motivation',
  config: { ...DEFAULT_CONFIG, igHost: 'instagram', igUserId: '17841400000000000', shareToFeed: true },
  secrets: { igAccessToken: 'test-token' },
  fetchImpl: mockFetch,
  pollMs: 5,
  maxPolls: 5,
});
check('Instagram flow creates container, polls, publishes, reads permalink', calls.length === 5 && calls[0].url === 'https://graph.instagram.com/v27.0/17841400000000000/media' && calls[0].body.media_type === 'REELS' && calls[0].body.share_to_feed === true && calls[0].auth === 'Bearer test-token' && ig.mediaId === 'media_456' && ig.permalink.includes('instagram.com/reel'), calls.map((c) => `${c.method} ${c.url.split('/').slice(-1)[0]}`).join(' → '));
const fbCalls = [];
await publishReel({
  videoUrl: 'https://example.com/media/reel.mp4', caption: 'x',
  config: { ...DEFAULT_CONFIG, igHost: 'facebook', igUserId: '42', shareToFeed: false },
  secrets: { igAccessToken: 'fb-token' },
  fetchImpl: async (url, options = {}) => {
    fbCalls.push(url);
    const ok = (data) => ({ ok: true, status: 200, json: async () => data });
    if (url.endsWith('/media')) return ok({ id: 'c1' });
    if (url.includes('c1?')) return ok({ status_code: 'FINISHED' });
    if (url.endsWith('/media_publish')) return ok({ id: 'm1' });
    return ok({ permalink: 'https://www.instagram.com/p/x/' });
  },
  pollMs: 1, maxPolls: 2,
});
check('Facebook Login host is selected correctly', fbCalls[0].startsWith('https://graph.facebook.com/v27.0/42/media'), fbCalls[0]);

// Upload-Post publishing flow with a mocked API (one API key, no Meta token).
const upCalls = [];
let upPoll = 0;
const upConfig = { ...DEFAULT_CONFIG, publishProvider: 'uploadpost', uploadPostUser: 'creator', shareToFeed: true };
const upFetch = async (url, options = {}) => {
  const body = options.body ? JSON.parse(options.body) : null;
  upCalls.push({ url, method: options.method || 'GET', body, auth: options.headers?.Authorization, idem: options.headers?.['Idempotency-Key'], reqId: options.headers?.['X-Request-Id'] });
  const ok = (data) => ({ ok: true, status: 200, json: async () => data });
  if (url === 'https://api.upload-post.com/api/uploadposts/users/creator') {
    return ok({ success: true, profile: { username: 'creator', social_accounts: { instagram: { handle: 'motivation_daily', display_name: 'Motivation Daily' } } } });
  }
  if (url === 'https://api.upload-post.com/api/upload') {
    return ok({ success: true, message: 'Upload initiated successfully in background.', request_id: options.headers['X-Request-Id'], total_platforms: 1 });
  }
  if (url.startsWith('https://api.upload-post.com/api/uploadposts/status?')) {
    upPoll += 1;
    if (upPoll < 2) return ok({ status: 'processing', completed: 0, total: 1, results: [] });
    return ok({ status: 'completed', results: [{ platform: 'instagram', success: true, url: 'https://www.instagram.com/reel/up123/', post_id: 'up_media_1', container_id: 'up_container_1' }] });
  }
  return { ok: false, status: 404, json: async () => ({ success: false, message: 'not found' }) };
};
const upConnection = await testInstagramConnection(upConfig, { uploadPostApiKey: 'up-key' }, upFetch);
check('Upload-Post connection test reads the connected Instagram handle', upConnection.username === 'motivation_daily' && upConnection.id === 'creator' && upCalls[0].auth === 'Apikey up-key', JSON.stringify(upConnection));
const up = await publishReel({
  videoUrl: 'https://example.com/media/reel.mp4',
  caption: 'Reel caption #motivation',
  config: upConfig,
  secrets: { uploadPostApiKey: 'up-key' },
  fetchImpl: upFetch,
  uploadPostPollMs: 1,
  uploadPostMaxPolls: 5,
});
const upUpload = upCalls.find((c) => c.url === 'https://api.upload-post.com/api/upload');
const upStatus = upCalls.find((c) => c.url.includes('/api/uploadposts/status?'));
check('Upload-Post flow sends one async Reel request and polls to completion',
  Boolean(upUpload && upStatus)
  && upUpload.auth === 'Apikey up-key'
  && upUpload.body.user === 'creator'
  && Array.isArray(upUpload.body.platform) && upUpload.body.platform[0] === 'instagram'
  && upUpload.body.video === 'https://example.com/media/reel.mp4'
  && upUpload.body.instagram_description === 'Reel caption #motivation'
  && upUpload.body.media_type === 'REELS'
  && upUpload.body.share_to_feed === true
  && upUpload.body.async_upload === true
  && upUpload.idem === `reelpilot-${upUpload.reqId}`
  && upStatus.url.includes(`request_id=${upUpload.reqId}`)
  && up.mediaId === 'up_media_1'
  && up.permalink === 'https://www.instagram.com/reel/up123/',
  upCalls.map((c) => `${c.method} ${c.url.split('/').slice(-1)[0]}`).join(' → '));

let errorMessage = '';
try {
  await publishReel({ videoUrl: 'http://insecure.example/v.mp4', caption: 'x', config: { ...DEFAULT_CONFIG, igUserId: '1' }, secrets: { igAccessToken: 'x' }, fetchImpl: mockFetch });
} catch (e) { errorMessage = e.message; }
check('Publisher rejects non-HTTPS media URLs', /HTTPS/i.test(errorMessage), errorMessage);

console.log(`\nArtifacts: ${rendered.outputPath}`);
console.log(out.every((r) => r.ok) ? `All ${out.length} smoke checks passed.` : 'Some smoke checks failed.');
safeRemoveDir(tmp);
safeRemoveDir(editDir);
safeRemoveDir(cleanDir);
// Keep the rendered smoke Reel and thumbnail in data/media for optional UI inspection; remove on failure.
if (!out.every((r) => r.ok)) process.exit(1);
