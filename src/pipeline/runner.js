import fs from 'node:fs';
import path from 'node:path';
import { addLog, addWarning, DATA_DIR, db, getJob, jobWarnings, updateJob } from '../db.js';
import { getConfig, getSecrets, configReadiness } from '../settings.js';
import { redactSensitive } from '../secrets.js';
import { discoverCandidates, discoverFallbackCandidates } from './discover.js';
import { downloadAuxFile, downloadDirectVideo, downloadSubtitles, downloadVideo } from './ytdlp.js';
import { buildAss, wordsFromSubtitleFiles } from './subtitles.js';
import { pickHighlightFromAudio, pickHighlightFromWords } from './highlight.js';
import { buildPostCaption } from './captions.js';
import { localDateKey } from '../time.js';
import { makeTempDir, probeDuration, probeResolution, renderReel, safeRemoveDir } from './editor.js';
import { transcribeVideo } from './transcribe.js';

function explainMissingPublish(checks) {
  const missing = [];
  if (!checks.instagram) missing.push('the Instagram connection details');
  if (!checks.publicUrl) missing.push('a public HTTPS app URL');
  if (!checks.rights) missing.push('the source rights confirmation');
  return `Publish skipped because setup is incomplete: add ${missing.join(', ')}.`;
}

function humanSize(bytes) {
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export async function publishExistingJob(jobId) {
  const job = getJob(jobId);
  if (!job) throw new Error('Job not found.');
  if (job.status === 'published') return job;
  if (!job.output_file) throw new Error('This job has no rendered video yet.');
  const config = getConfig();
  const secrets = getSecrets(config);
  const { checks, publicBaseUrl } = configReadiness(config);
  if (!config.rightsConfirmed) {
    throw new Error('Confirm that you own or have permission to reuse the source videos before publishing.');
  }
  if (!checks.instagram) throw new Error('Connect Instagram first in Settings → Instagram publishing.');
  if (!checks.publicUrl) throw new Error('Set a public HTTPS app URL in Settings before publishing.');

  const videoUrl = `${publicBaseUrl}/media/${job.output_file}`;
  updateJob(jobId, { status: 'running', step: 'publishing', progress: 93, error: null, video_url: videoUrl });
  const usingUploadPost = config.publishProvider === 'uploadpost';
  addLog(jobId, 'info', usingUploadPost
    ? 'Sending the Reel to Upload-Post for Instagram publishing.'
    : (config.igHost === 'facebook' ? 'Sending the Reel to Instagram (Facebook Login host).' : 'Sending the Reel to Instagram.'));

  let lastStep = 'publishing';
  try {
    const { publishReel } = await import('./instagram.js');
    const result = await publishReel({
      videoUrl,
      caption: job.caption || '',
      config,
      secrets,
      onProgress: (message) => {
        addLog(jobId, 'info', message);
        if (/process/i.test(message)) lastStep = 'processing';
        if (/Publishing/i.test(message)) lastStep = 'publishing';
      },
    });
    const updated = updateJob(jobId, {
      status: 'published',
      step: 'published',
      progress: 100,
      ig_container_id: result.containerId,
      ig_media_id: result.mediaId,
      permalink: result.permalink || null,
      video_url: videoUrl,
      error: null,
      published_at: new Date().toISOString(),
    });
    addLog(jobId, 'success', result.permalink ? `Published to Instagram: ${result.permalink}` : `Published to Instagram (media ID ${result.mediaId}).`);
    return updated;
  } catch (error) {
    const message = redactSensitive(error.message || 'Instagram publishing failed.');
    updateJob(jobId, {
      status: 'failed',
      step: lastStep === 'processing' ? 'publish_processing_failed' : 'publish_failed',
      error: `Publish failed: ${message}`,
    });
    addLog(jobId, 'error', `Publish failed: ${message}`);
    throw new Error(message);
  }
}

export async function runJob(jobId) {
  const initial = getJob(jobId);
  if (!initial) return null;
  if (initial.output_file) return publishExistingJob(jobId);

  const config = getConfig();
  const secrets = getSecrets(config);
  let tempDir = null;

  try {
    const isLocal = String(initial.source_url || '').startsWith('local:');
    updateJob(jobId, { status: 'running', step: isLocal ? 'download' : 'discover', progress: 4, error: null });
    addLog(jobId, 'info', initial.type === 'scheduled' ? 'Scheduled run started automatically.' : 'Run started.');

    let candidates = [];
    let searchError = '';
    if (isLocal) {
      tempDir = makeTempDir(jobId);
    } else {
      try {
        const discovery = await discoverCandidates(initial, config, secrets);
        candidates = discovery.candidates;
        for (const warning of discovery.searchErrors.slice(0, 2)) addWarning(jobId, `Search warning: ${warning}`);
        addLog(jobId, 'info', `Found ${candidates.length} candidate video${candidates.length === 1 ? '' : 's'}.`);
      } catch (error) {
        searchError = error.message || 'Search failed.';
        addWarning(jobId, `Search warning: ${searchError}`);
      }
      tempDir = makeTempDir(jobId);
    }
    let chosen = null;
    let downloaded = null;
    let subtitleFiles = [];
    let lastDownloadError = '';
    let attemptCount = 0;

    const trySource = async (candidate) => {
      attemptCount += 1;
      const attemptDir = `${tempDir}/try-${attemptCount}`;
      updateJob(jobId, {
        source_url: candidate.url,
        source_id: candidate.id,
        source_title: candidate.title,
        source_channel: candidate.channel || '',
        step: 'download',
        progress: Math.min(34, 12 + attemptCount * 4),
      });
      addLog(jobId, 'info', `Trying source ${attemptCount}: “${candidate.title}”${candidate.channel ? ` by ${candidate.channel}` : ''}.`);

      let subs = { files: [] };
      let video;
      if (candidate.downloadUrl) {
        if (candidate.subtitleUrl) {
          const captionFile = await downloadAuxFile(candidate.subtitleUrl, attemptDir, 'source.ia.vtt');
          if (captionFile) subs.files = [captionFile];
        }
        video = await downloadDirectVideo(candidate.downloadUrl, attemptDir);
      } else {
        subs = await downloadSubtitles(candidate.url, attemptDir, config, secrets);
        if (subs.files.length) addLog(jobId, 'info', 'Caption track found.');
        else if (subs.error && /bot check/i.test(subs.error)) addWarning(jobId, 'No caption track could be fetched.');
        video = await downloadVideo(candidate.url, attemptDir, config, secrets);
      }

      if (video.ok) {
        const resolution = await probeResolution(video.file);
        if (resolution.height && resolution.height < 720) {
          lastDownloadError = `Source is too low quality (${resolution.width}x${resolution.height}).`;
          addWarning(jobId, `Source ${attemptCount} skipped: ${lastDownloadError}`);
          return;
        }
        if (resolution.height) addLog(jobId, 'info', `Source resolution: ${resolution.width}x${resolution.height}.`);
        subtitleFiles = subs.files;
        chosen = candidate;
        downloaded = video;
        return;
      }
      lastDownloadError = video.error || 'Download failed.';
      addWarning(jobId, `Source ${attemptCount} skipped: ${lastDownloadError}`);
    };

    if (isLocal) {
      const localPath = initial.source_url.slice('local:'.length);
      if (!fs.existsSync(localPath)) {
        throw new Error('The upload was lost when the server restarted. Upload the video again.');
      }
      chosen = { url: localPath, title: path.basename(localPath), channel: 'Uploaded', id: 'upload' };
      downloaded = { ok: true, file: localPath };
      subtitleFiles = [];
      addLog(jobId, 'info', `Using uploaded video: ${path.basename(localPath)}.`);
    }

    for (const candidate of candidates.slice(0, 3)) {
      if (downloaded) break;
      await trySource(candidate);
    }

    // Only scheduled runs may fall back to the public library; manual and uploaded sources keep their chosen topic.
    if (!downloaded && !isLocal && initial.type === 'scheduled') {
      addLog(jobId, 'info', 'No YouTube download worked. Checking the free public video library (Archive.org) instead.');
      let fallbackCandidates = [];
      try {
        fallbackCandidates = await discoverFallbackCandidates(initial, config);
      } catch (error) {
        addWarning(jobId, `Public library search failed: ${error.message || error}`);
      }
      if (fallbackCandidates.length) {
        addLog(jobId, 'info', `Found ${fallbackCandidates.length} public library video${fallbackCandidates.length === 1 ? '' : 's'}.`);
      }
      for (const candidate of fallbackCandidates.slice(0, 3)) {
        if (downloaded) break;
        await trySource(candidate);
      }
    }

    if (!chosen || !downloaded) {
      throw new Error(`Could not download a source video. ${lastDownloadError || searchError || 'No usable candidate was found.'} The next scheduled run tries again. To use YouTube from this server, add cookies or a residential proxy in Settings → Source access.`);
    }

    updateJob(jobId, { step: 'download', progress: 36 });
    const duration = await probeDuration(downloaded.file);
    addLog(jobId, 'info', `Downloaded ${chosen.title ? `“${chosen.title}”` : 'the source video'} (${Math.round(duration)} seconds).`);

    updateJob(jobId, { step: 'analyze', progress: 42 });
    let words = wordsFromSubtitleFiles(subtitleFiles);
    if (words.length >= 8) {
      addLog(jobId, 'info', `Read ${words.length} timed caption words. Looking for the strongest hook.`);
    } else {
      addLog(jobId, 'info', 'No usable captions found. Trying speech recognition for subtitles.');
      const sttStartedAt = Date.now();
      const transcribed = await transcribeVideo(downloaded.file, (event) => {
        if (event.type === 'start') addLog(jobId, 'info', `Speech recognition started (${event.model}). On the free server this can take a few minutes.`);
        if (event.type === 'error') addLog(jobId, 'warn', `Speech recognition did not finish: ${event.message}`);
        if (event.type === 'done') addLog(jobId, 'info', `Speech recognition finished in ${Math.round((Date.now() - sttStartedAt) / 1000)}s.`);
      });
      if (transcribed.length >= 8) {
        words = transcribed;
        addLog(jobId, 'info', `Recognized ${words.length} timed words. Looking for the strongest hook.`);
      } else {
        addLog(jobId, 'info', 'Speech recognition unavailable or found no words. Looking for the strongest audio moment instead.');
      }
    }

    const options = {
      duration,
      minDuration: Number(config.clipMin) || 20,
      maxDuration: Number(config.clipMax) || 40,
      customHookWords: config.hookWords,
      sourceId: chosen.id,
      title: chosen.title,
    };
    let highlight = words.length >= 8 ? pickHighlightFromWords(words, options) : null;
    if (!highlight) highlight = await pickHighlightFromAudio(downloaded.file, options);
    if (!highlight || highlight.clipEnd - highlight.clipStart < 6) {
      throw new Error('Could not find a clean clip window in this video.');
    }
    const clipStart = Math.max(0, Math.min(highlight.clipStart, duration - 6));
    const clipEnd = Math.min(duration, Math.max(highlight.clipEnd, clipStart + 6));
    const hookText = highlight.hookText || 'STOP SCROLLING';
    const caption = buildPostCaption({
      hookText,
      transcriptExcerpt: highlight.transcriptExcerpt,
      source: { channel: chosen.channel, url: chosen.url },
      config,
    });

    updateJob(jobId, {
      clip_start: clipStart,
      clip_end: clipEnd,
      highlight_reason: highlight.reason,
      transcript_excerpt: highlight.transcriptExcerpt || '',
      hook_text: hookText,
      caption,
      step: 'edit',
      progress: 52,
    });
    addLog(jobId, 'info', `Selected ${(clipEnd - clipStart).toFixed(1)}s from ${Math.floor(clipStart / 60)}:${String(Math.floor(clipStart % 60)).padStart(2, '0')}. ${highlight.reason}.`);
    addLog(jobId, 'info', 'Rendering 9:16 Reel with zoom punches, color grade, hook card and animated captions.');

    const ass = buildAss({
      words,
      hookText,
      clipStart,
      clipEnd,
      config,
      source: { channel: chosen.channel, url: chosen.url },
    });

    let musicPath = null;
    if (config.backgroundMusic) {
      const musicDir = path.join(DATA_DIR, 'music');
      fs.mkdirSync(musicDir, { recursive: true });
      const localMusic = path.join(musicDir, 'bg.mp3');
      if (!fs.existsSync(localMusic)) {
        try {
          const response = await fetch('https://frema.itlibra.com/api/asset/bgm-exploration-calm-3/download?format=mp3', { signal: AbortSignal.timeout(60000) });
          if (response.ok && response.body) {
            const out = fs.createWriteStream(localMusic);
            for await (const chunk of response.body) out.write(chunk);
            await new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); out.end(); });
            addLog(jobId, 'info', 'Background music downloaded and cached.');
          }
        } catch (error) {
          addLog(jobId, 'info', 'Background music could not be downloaded; rendering without it.');
        }
      }
      if (fs.existsSync(localMusic)) musicPath = localMusic;
    }

    updateJob(jobId, { progress: 64 });
    const rendered = await renderReel({
      sourcePath: downloaded.file,
      tempDir,
      jobId,
      clipStart,
      clipEnd,
      assContent: ass,
      config,
      musicPath,
    });

    const baseForMedia = configReadiness(config).publicBaseUrl;
    const publicVideoUrl = baseForMedia ? `${baseForMedia}/media/${rendered.outputFile}` : null;
    updateJob(jobId, {
      output_file: rendered.outputFile,
      thumb_file: rendered.thumbFile,
      video_url: publicVideoUrl,
      status: 'ready',
      step: 'ready',
      progress: 90,
    });
    addLog(jobId, 'success', `Reel rendered (${humanSize((await import('node:fs')).statSync(rendered.outputPath).size)}).`);

    if (initial.publish_requested !== 1) {
      addLog(jobId, 'info', 'Preview only: publish was not requested for this run.');
      return getJob(jobId);
    }
    const { checks } = configReadiness(config);
    if (!checks.canPublish) {
      addWarning(jobId, explainMissingPublish(checks));
      return getJob(jobId);
    }

    // Do not publish more than the daily limit, even if many Reels are ready.
    const latestConfig = getConfig();
    const tz = latestConfig.timezone || 'UTC';
    const todayKey = localDateKey(new Date(), tz);
    const since = new Date(Date.now() - 2 * 86400000).toISOString();
    const publishedRows = db.prepare("SELECT published_at FROM jobs WHERE status = 'published' AND published_at >= ?").all(since);
    const publishedToday = publishedRows.filter((r) => {
      const d = new Date(r.published_at);
      return !Number.isNaN(d.getTime()) && localDateKey(d, tz) === todayKey;
    }).length;
    const dailyLimit = Math.min(8, Math.max(1, Math.round(Number(latestConfig.dailyPostCount) || 2)));
    if (publishedToday >= dailyLimit) {
      addLog(jobId, 'info', `Daily publish limit of ${dailyLimit} reached. This Reel stays ready for the next day or a manual publish.`);
      return getJob(jobId);
    }

    try {
      return await publishExistingJob(jobId);
    } catch {
      // The error and output file are already saved by publishExistingJob.
      return getJob(jobId);
    }
  } catch (error) {
    const message = redactSensitive(error.message || 'The run failed.');
    const jobNow = getJob(jobId);
    updateJob(jobId, {
      status: 'failed',
      step: jobNow?.output_file ? 'publish_failed' : 'failed',
      error: message,
      warnings: jobWarnings(jobNow),
    });
    addLog(jobId, 'error', message);
    return getJob(jobId);
  } finally {
    safeRemoveDir(tempDir);
  }
}
