import fs from 'node:fs';
import path from 'node:path';
import { addLog, addWarning, DATA_DIR, MEDIA_DIR, db, createJob, getJob, jobWarnings, updateJob } from '../db.js';
import { getConfig, getSecrets, configReadiness } from '../settings.js';
import { redactSensitive } from '../secrets.js';
import { discoverCandidates, discoverFallbackCandidates, discoverTelegramCandidates } from './discover.js';
import { downloadAuxFile, downloadDirectVideo, downloadSubtitles, downloadVideo } from './ytdlp.js';
import { buildAss, wordsFromSubtitleFiles } from './subtitles.js';
import { makeHookText } from './highlight.js';
import { buildPostCaption } from './captions.js';
import { localDateKey } from '../time.js';
import { makeTempDir, probeDuration, probeResolution, renderReel, safeRemoveDir } from './editor.js';
import { transcribeVideo } from './transcribe.js';
import { containsUnsafeContent, SAFE_SKIP_REASON } from './safety.js';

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
  updateJob(jobId, {
    status: 'running',
    step: 'publishing',
    progress: 93,
    error: null,
    video_url: videoUrl,
    publish_started_at: new Date().toISOString(),
    publish_uncertain: 0,
  });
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
      publish_uncertain: 0,
      published_at: new Date().toISOString(),
    });
    addLog(jobId, 'success', result.permalink ? `Published to Instagram: ${result.permalink}` : `Published to Instagram (media ID ${result.mediaId}).`);
    // A published Reel leaves the reserve: remove its files and free the space.
    try {
      if (job.output_file) fs.rmSync(path.join(MEDIA_DIR, job.output_file), { force: true });
      if (job.thumb_file) fs.rmSync(path.join(MEDIA_DIR, job.thumb_file), { force: true });
    } catch {
      // The cloud backup removes the file at the next sync even if this fails.
    }
    const cleaned = updateJob(jobId, { output_file: null, thumb_file: null });
    addLog(jobId, 'info', 'Published Reel removed from the reserve.');
    return cleaned || updated;
  } catch (error) {
    const message = redactSensitive(error.message || 'Instagram publishing failed.');
    updateJob(jobId, {
      status: 'failed',
      step: lastStep === 'processing' ? 'publish_processing_failed' : 'publish_failed',
      // The upload may have reached Instagram before the error. Ask before a retry.
      publish_uncertain: 1,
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
      // Auto runs without cookies skip YouTube: it blocks cloud servers, and every
      // failed attempt costs about a minute. Public sources are used instead.
      const skipYoutube = initial.type === 'scheduled' && !initial.source_url && !secrets.ytCookies;
      if (skipYoutube) {
        addLog(jobId, 'info', 'YouTube needs cookies on this server. Using public sources instead.');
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
      }
      tempDir = makeTempDir(jobId);
    }
    let chosen = null;
    let downloaded = null;
    let subtitleFiles = [];
    let lastDownloadError = '';
    let attemptCount = 0;

    const trySource = async (candidate) => {
      if (containsUnsafeContent(candidate.title, candidate.channel)) {
        addWarning(jobId, `Source skipped: ${SAFE_SKIP_REASON}`);
        addLog(jobId, 'info', `Skipped source “${String(candidate.title || '').slice(0, 60)}”: ${SAFE_SKIP_REASON}`);
        return;
      }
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

    // Only scheduled runs may fall back to public sources; manual and uploaded sources keep their chosen topic.
    if (!downloaded && !isLocal && initial.type === 'scheduled') {
      let telegramCandidates = [];
      try {
        telegramCandidates = await discoverTelegramCandidates(config);
      } catch (error) {
        addWarning(jobId, `Telegram search failed: ${error.message || error}`);
      }
      if (telegramCandidates.length) {
        addLog(jobId, 'info', `Found ${telegramCandidates.length} video${telegramCandidates.length === 1 ? '' : 's'} in Telegram channels.`);
        for (const candidate of telegramCandidates.slice(0, 3)) {
          if (downloaded) break;
          await trySource(candidate);
        }
      } else if (String(config.telegramChannels || '').trim()) {
        addLog(jobId, 'info', 'No new video was found in the Telegram channels.');
      }
    }
    if (!downloaded && !isLocal && initial.type === 'scheduled') {
      addLog(jobId, 'info', 'Checking the free public video library (Archive.org) instead.');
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
    const captionWords = wordsFromSubtitleFiles(subtitleFiles);
    if (captionWords.length >= 8) {
      addLog(jobId, 'info', `Read ${captionWords.length} timed caption words for subtitles.`);
    } else {
      // Speech recognition runs on each small clip instead of the whole source,
      // so a long source video never hits the time limit.
      addLog(jobId, 'info', 'No usable captions found. Speech recognition runs on each clip.');
    }

    // Hook finding is skipped: take several evenly spaced nice moments from the video.
    const clipMin = Math.max(12, Number(config.clipMin) || 20);
    const clipMax = Math.max(clipMin, Number(config.clipMax) || 40);
    const clipDur = Math.min(clipMax, Math.max(clipMin, Math.round((clipMin + clipMax) / 2)));
    const reelCount = Math.min(3, Math.max(1, Math.floor(duration / Math.max(clipDur, 12))));
    addLog(jobId, 'info', `Splitting the video into ${reelCount} Reel${reelCount === 1 ? '' : 's'} of about ${clipDur}s. No hook search.`);

    const windows = [];
    for (let i = 0; i < reelCount; i += 1) {
      const segStart = i * (duration / reelCount);
      const segEnd = (i + 1) * (duration / reelCount);
      const center = (segStart + segEnd) / 2;
      let start = center - clipDur / 2;
      start = Math.max(0, Math.min(start, Math.max(0, duration - clipDur)));
      const end = Math.min(duration, start + clipDur);
      if (end - start >= 6) windows.push({ start, end });
    }
    if (!windows.length) {
      const start = 0;
      const end = Math.min(duration, clipDur);
      if (end - start < 6) throw new Error('The source video is too short for a Reel.');
      windows.push({ start, end });
    }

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

    const baseForMedia = configReadiness(config).publicBaseUrl;
    const createdExtraJobs = [];
    let firstRendered = null;

    for (let wi = 0; wi < windows.length; wi += 1) {
      const { start: clipStart, end: clipEnd } = windows[wi];
      const logPrefix = windows.length > 1 ? `Reel ${wi + 1}/${windows.length}: ` : '';
      let clipWords = [];
      let assWords = [];
      let assStart = clipStart;
      let assEnd = clipEnd;
      if (captionWords.length >= 8) {
        clipWords = captionWords.filter((w) => w.start >= clipStart - 0.08 && w.start < clipEnd - 0.05);
        assWords = captionWords;
      } else {
        const sttStartedAt = Date.now();
        addLog(jobId, 'info', `${logPrefix}Speech recognition for this clip started.`);
        const transcribed = await transcribeVideo(downloaded.file, (event) => {
          if (event.type === 'start') addLog(jobId, 'info', `${logPrefix}Speech recognition started (${event.model}).`);
          if (event.type === 'error') addLog(jobId, 'warn', `${logPrefix}Speech recognition did not finish: ${event.message}`);
        }, { start: clipStart, duration: clipEnd - clipStart });
        if (transcribed.length >= 4) {
          clipWords = transcribed;
          assWords = transcribed;
          assStart = 0;
          assEnd = clipEnd - clipStart;
          addLog(jobId, 'info', `${logPrefix}Recognized ${transcribed.length} words in ${Math.round((Date.now() - sttStartedAt) / 1000)}s.`);
        } else {
          addLog(jobId, 'info', `${logPrefix}No speech words found. Subtitles are skipped for this clip.`);
        }
      }

      const hookText = clipWords.length >= 2
        ? makeHookText(clipWords, chosen.title)
        : (String(chosen.title || '').trim().slice(0, 42).toUpperCase() || 'STOP SCROLLING');
      const transcriptExcerpt = clipWords.map((w) => w.text).join(' ').slice(0, 900);
      if (containsUnsafeContent(chosen.title, chosen.channel, hookText, transcriptExcerpt)) {
        addWarning(jobId, `${logPrefix}Reel skipped: ${SAFE_SKIP_REASON}`);
        addLog(jobId, 'warn', `${logPrefix}Reel not made: ${SAFE_SKIP_REASON}`);
        continue;
      }
      const caption = buildPostCaption({
        hookText,
        transcriptExcerpt,
        source: { channel: chosen.channel, url: chosen.url },
        config,
      });

      const ass = buildAss({
        words: assWords,
        hookText,
        clipStart: assStart,
        clipEnd: assEnd,
        config,
        source: { channel: chosen.channel, url: chosen.url },
      });

      addLog(jobId, 'info', `${logPrefix}Rendering ${Math.round(clipEnd - clipStart)}s clip from ${Math.floor(clipStart / 60)}:${String(Math.floor(clipStart % 60)).padStart(2, '0')}.`);
      updateJob(jobId, { step: 'edit', progress: wi === 0 ? 52 : Math.min(90, 52 + wi * 12) });

      const rendered = await renderReel({
        sourcePath: downloaded.file,
        tempDir,
        jobId: jobId,
        clipStart,
        clipEnd,
        assContent: ass,
        config,
        musicPath,
      });

      const publicVideoUrl = baseForMedia ? `${baseForMedia}/media/${rendered.outputFile}` : null;
      const size = (await import('node:fs')).statSync(rendered.outputPath).size;

      if (wi === 0) {
        updateJob(jobId, {
          clip_start: clipStart,
          clip_end: clipEnd,
          highlight_reason: 'Evenly spaced clip from the video',
          transcript_excerpt: transcriptExcerpt,
          hook_text: hookText,
          caption,
          output_file: rendered.outputFile,
          thumb_file: rendered.thumbFile,
          video_url: publicVideoUrl,
          progress: Math.min(88, 52 + wi * 12),
        });
        firstRendered = rendered;
        addLog(jobId, 'success', `Reel rendered (${humanSize(size)}).`);
      } else {
        try {
          const extraJob = createJob({ type: initial.type === 'upload' ? 'upload' : 'manual', sourceUrl: chosen.url, publish: false, slotKey: `reserve-${jobId}-${wi + 1}-${Date.now().toString(36)}` });
          updateJob(extraJob.id, {
            source_id: chosen.id,
            source_title: chosen.title,
            source_channel: chosen.channel || '',
            clip_start: clipStart,
            clip_end: clipEnd,
            highlight_reason: 'Evenly spaced clip from the video',
            transcript_excerpt: transcriptExcerpt,
            hook_text: hookText,
            caption,
            output_file: rendered.outputFile,
            thumb_file: rendered.thumbFile,
            video_url: publicVideoUrl,
            status: 'ready',
            step: 'ready',
            progress: 90,
          });
          addLog(extraJob.id, 'info', `Extra Reel from the same source video.`);
          addLog(extraJob.id, 'success', `Reel rendered (${humanSize(size)}).`);
          createdExtraJobs.push(extraJob.id);
        } catch (extraError) {
          addWarning(jobId, `Extra Reel ${wi + 1} could not be saved: ${extraError.message || extraError}`);
        }
      }
    }

    if (!firstRendered) {
      throw new Error(`${SAFE_SKIP_REASON} No Reel was made from this source. The next run tries another video.`);
    }
    // The main job stays "running" until every Reel from this source is done.
    updateJob(jobId, { status: 'ready', step: 'ready', progress: 90 });
    if (createdExtraJobs.length) {
      addLog(jobId, 'info', `Created ${createdExtraJobs.length} extra Reel${createdExtraJobs.length === 1 ? '' : 's'} from the same video (job IDs ${createdExtraJobs.join(', ')}).`);
    }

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
