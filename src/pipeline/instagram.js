import crypto from 'node:crypto';
import { redactSensitive } from '../secrets.js';

const API_VERSION = process.env.IG_API_VERSION || 'v27.0';
const HOSTS = {
  instagram: 'https://graph.instagram.com',
  facebook: 'https://graph.facebook.com',
};
const UPLOAD_POST_BASE = (process.env.UPLOAD_POST_API_BASE || 'https://api.upload-post.com').replace(/\/+$/, '');

function publishProvider(config) {
  return config?.publishProvider === 'uploadpost' ? 'uploadpost' : 'meta';
}

async function uploadPostRequest(url, { method = 'GET', token, body, headers = {}, fetchImpl = fetch, timeoutMs = 45000 } = {}) {
  if (!token) throw new Error('Add the Upload-Post API key in Settings first.');
  const response = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Apikey ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok || data?.success === false) {
    const message = data?.message || data?.error || `Upload-Post returned HTTP ${response.status}.`;
    const code = data?.error_code ? ` (${data.error_code})` : '';
    throw new Error(redactSensitive(`${message}${code}`));
  }
  return data;
}

function findInstagramResult(results) {
  if (Array.isArray(results)) return results.find((item) => item?.platform === 'instagram') || null;
  if (results && typeof results === 'object') return results.instagram || null;
  return null;
}

function readUploadPostResult(results, trackingId) {
  const instagram = findInstagramResult(results);
  if (!instagram) throw new Error('Upload-Post did not return an Instagram result.');
  if (instagram.skipped) {
    throw new Error('Instagram is not connected to this Upload-Post profile. Connect it in Upload-Post, then test the connection.');
  }
  if (instagram.success !== true) {
    throw new Error(redactSensitive(instagram.error || instagram.message || 'Upload-Post could not publish the Reel to Instagram.'));
  }
  let permalink = instagram.url || instagram.post_url || instagram.permalink || '';
  if (permalink && !/^https?:\/\//i.test(permalink)) permalink = '';
  return {
    containerId: String(instagram.container_id || ''),
    mediaId: String(instagram.post_id || instagram.publish_id || trackingId || ''),
    permalink,
  };
}

async function publishWithUploadPost({ videoUrl, caption, config, secrets, onProgress, fetchImpl, pollMs, maxPolls }) {
  const requestId = crypto.randomUUID();
  onProgress('Sending the Reel to Upload-Post');
  const created = await uploadPostRequest(`${UPLOAD_POST_BASE}/api/upload`, {
    method: 'POST',
    token: secrets.uploadPostApiKey,
    fetchImpl,
    timeoutMs: 90000,
    headers: {
      'Idempotency-Key': `reelpilot-${requestId}`,
      'X-Request-Id': requestId,
    },
    body: {
      user: config.uploadPostUser,
      platform: ['instagram'],
      video: videoUrl,
      instagram_description: caption,
      media_type: 'REELS',
      share_to_feed: Boolean(config.shareToFeed),
      async_upload: true,
      request_id: requestId,
    },
  });
  if (created?.results) return readUploadPostResult(created.results, created.request_id || requestId);

  const trackingId = created?.request_id || requestId;
  onProgress('Waiting for Upload-Post to publish the Reel');
  let lastData = null;
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    const data = await uploadPostRequest(
      `${UPLOAD_POST_BASE}/api/uploadposts/status?request_id=${encodeURIComponent(trackingId)}`,
      { token: secrets.uploadPostApiKey, fetchImpl },
    );
    lastData = data;
    const status = data?.status || 'pending';
    if (status === 'completed') return readUploadPostResult(data.results, trackingId);
    if (status === 'failed' || status === 'retryable') {
      const instagram = findInstagramResult(data.results);
      const reason = instagram?.error || instagram?.message || data?.message || `Upload-Post status is ${status}.`;
      throw new Error(redactSensitive(reason));
    }
    if (status === 'not_found') throw new Error('Upload-Post could not find this upload request. Try publishing again.');
    if (attempt < maxPolls - 1) await sleep(pollMs);
  }
  throw new Error(`Upload-Post is still processing the Reel (status: ${lastData?.status || 'pending'}). Check Instagram before you publish again.`);
}

function apiBase(config, overrideBase) {
  return (overrideBase || HOSTS[config.igHost] || HOSTS.instagram).replace(/\/+$/, '');
}

async function graphRequest(url, { method = 'GET', token, body, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45000),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data?.error?.message || `Instagram API returned HTTP ${response.status}.`;
    const code = data?.error?.code ? ` (code ${data.error.code})` : '';
    throw new Error(redactSensitive(`${message}${code}`));
  }
  return data;
}

export function isPublishConfigured(config, secrets) {
  if (publishProvider(config) === 'uploadpost') {
    return Boolean(config.uploadPostUser && secrets.uploadPostApiKey);
  }
  return Boolean(config.igUserId && secrets.igAccessToken);
}

export async function testInstagramConnection(config, secrets, fetchImpl = fetch) {
  if (!isPublishConfigured(config, secrets)) {
    throw new Error(publishProvider(config) === 'uploadpost'
      ? 'Add the Upload-Post profile name and API key first.'
      : 'Add the Instagram user ID and access token first.');
  }
  if (publishProvider(config) === 'uploadpost') {
    const data = await uploadPostRequest(`${UPLOAD_POST_BASE}/api/uploadposts/users/${encodeURIComponent(config.uploadPostUser)}`, {
      token: secrets.uploadPostApiKey,
      fetchImpl,
    });
    const profile = data?.profile;
    if (!profile) throw new Error('Upload-Post could not find this profile. Check the profile name in Upload-Post.');
    const instagram = profile.social_accounts?.instagram;
    if (!instagram) {
      throw new Error('Instagram is not connected to this Upload-Post profile yet. Connect it at app.upload-post.com/manage-users, then test again.');
    }
    if (typeof instagram === 'object' && instagram.reauth_required) {
      throw new Error('Instagram needs to be reconnected in Upload-Post before it can publish.');
    }
    const handle = typeof instagram === 'object' ? (instagram.handle || instagram.username || instagram.display_name || '') : '';
    return { username: String(handle).replace(/^@/, ''), id: profile.username || config.uploadPostUser };
  }
  const hosts = config.igHost === 'facebook' ? ['facebook'] : ['instagram', 'facebook'];
  let lastError = null;
  for (const host of hosts) {
    try {
      const url = `${HOSTS[host]}/${API_VERSION}/${encodeURIComponent(config.igUserId)}?fields=username`;
      const data = await graphRequest(url, { token: secrets.igAccessToken, fetchImpl });
      return { username: data?.username || '', id: data?.id || config.igUserId, host };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('Could not connect to Instagram.');
}

// Test the saved login type first. If it fails, try the other Meta host so the user does not choose.
async function resolvePublishBase(config, igUser, token, fetchImpl) {
  const primary = apiBase(config);
  if (config.igHost === 'facebook') return primary;
  try {
    await graphRequest(`${primary}/${API_VERSION}/${igUser}?fields=username`, { token, fetchImpl });
    return primary;
  } catch (primaryError) {
    try {
      await graphRequest(`${HOSTS.facebook}/${API_VERSION}/${igUser}?fields=username`, { token, fetchImpl });
      return HOSTS.facebook;
    } catch {
      throw primaryError;
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function publishReel({
  videoUrl,
  caption,
  config,
  secrets,
  onProgress = () => {},
  fetchImpl = fetch,
  pollMs = Number(process.env.IG_POLL_MS || 12000),
  maxPolls = Number(process.env.IG_MAX_POLLS || 30),
  uploadPostPollMs = Number(process.env.UPLOAD_POST_POLL_MS || 10000),
  uploadPostMaxPolls = Number(process.env.UPLOAD_POST_MAX_POLLS || 120),
}) {
  if (!isPublishConfigured(config, secrets)) {
    throw new Error(publishProvider(config) === 'uploadpost'
      ? 'Instagram is not connected. Add the Upload-Post profile name and API key in Settings.'
      : 'Instagram is not connected. Add the user ID and access token in Settings.');
  }
  if (!/^https:\/\//i.test(videoUrl || '')) {
    throw new Error('Instagram needs a public HTTPS video URL. Set the public URL in Settings first.');
  }
  if (publishProvider(config) === 'uploadpost') {
    return publishWithUploadPost({
      videoUrl, caption, config, secrets, onProgress, fetchImpl,
      pollMs: uploadPostPollMs,
      maxPolls: uploadPostMaxPolls,
    });
  }
  const igUser = encodeURIComponent(config.igUserId);
  const token = secrets.igAccessToken;
  const base = await resolvePublishBase(config, igUser, token, fetchImpl);

  onProgress('Creating Instagram Reel container');
  const created = await graphRequest(`${base}/${API_VERSION}/${igUser}/media`, {
    method: 'POST',
    token,
    fetchImpl,
    body: {
      media_type: 'REELS',
      video_url: videoUrl,
      caption,
      share_to_feed: Boolean(config.shareToFeed),
      thumb_offset: 1000,
    },
  });
  const containerId = created?.id;
  if (!containerId) throw new Error('Instagram did not return a container ID.');

  onProgress('Waiting for Instagram to process the video');
  let status = 'IN_PROGRESS';
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    const info = await graphRequest(
      `${base}/${API_VERSION}/${encodeURIComponent(containerId)}?fields=status_code,status`,
      { token, fetchImpl },
    );
    status = info?.status_code || 'IN_PROGRESS';
    if (status === 'FINISHED' || status === 'PUBLISHED') break;
    if (status === 'ERROR' || status === 'EXPIRED') {
      throw new Error(`Instagram could not process the video (${info?.status || status}).`);
    }
    if (attempt < maxPolls - 1) await sleep(pollMs);
  }
  if (status !== 'FINISHED' && status !== 'PUBLISHED') {
    throw new Error('Instagram is still processing the video. Try publishing again in a few minutes.');
  }

  onProgress('Publishing the Reel to Instagram');
  const published = await graphRequest(`${base}/${API_VERSION}/${igUser}/media_publish`, {
    method: 'POST',
    token,
    fetchImpl,
    body: { creation_id: containerId },
  });
  const mediaId = published?.id;
  if (!mediaId) throw new Error('Instagram did not return a media ID after publishing.');

  let permalink = '';
  try {
    const info = await graphRequest(`${base}/${API_VERSION}/${encodeURIComponent(mediaId)}?fields=permalink`, { token, fetchImpl });
    permalink = info?.permalink || '';
  } catch {
    // The Reel is already live. A missing permalink is not a publish failure.
  }
  return { containerId, mediaId, permalink };
}
