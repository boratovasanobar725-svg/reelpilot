(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  const state = {
    data: null,
    view: 'dashboard',
    filter: 'all',
    settingsDirty: false,
    clearCookies: false,
    saving: false,
    previewJobId: null,
    zoomIntensity: 'medium',
    formTimes: [],
    pollTimer: null,
    toastTimer: null,
    authChecked: false,
    tzInitDone: false,
  };

  const VIEW_META = {
    dashboard: { eyebrow: 'Overview', title: 'Dashboard' },
    reels: { eyebrow: 'Library', title: 'Reels' },
    settings: { eyebrow: 'Configuration', title: 'Settings' },
  };

  /* ---------------- Helpers ---------------- */
  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function safeUrl(value) {
    return /^https?:\/\//i.test(String(value || '')) ? esc(value) : '#';
  }
  function fmtTime(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    const m = Math.floor(s / 60);
    return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  }
  function fmtDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const yesterday = new Date(now.getTime() - 86400000).toDateString() === d.toDateString();
    if (sameDay) return `Today, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    if (yesterday) return `Yesterday, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  function fmtClock(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function listNames(items) {
    if (items.length <= 1) return items.join('');
    return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
  }
  function missingPublishItems(checks) {
    const missing = [];
    if (!checks.instagram) missing.push('Instagram access');
    if (!checks.publicUrl) missing.push('a public HTTPS URL');
    if (!checks.rights) missing.push('the source rights confirmation');
    return missing;
  }
  function statusInfo(job) {
    switch (job.status) {
      case 'published': return { key: 'published', label: 'Published', chip: 'success' };
      case 'ready': return { key: 'ready', label: 'Ready', chip: 'success' };
      case 'failed': return { key: 'failed', label: job.step === 'publish_failed' || job.step === 'publish_processing_failed' ? 'Publish failed' : 'Failed', chip: 'danger' };
      case 'running': return { key: 'working', label: 'Working', chip: 'live' };
      case 'queued': return { key: 'working', label: job.step === 'publish_queued' ? 'Publish queued' : 'Queued', chip: 'warn' };
      default: return { key: 'working', label: 'Pending', chip: 'neutral' };
    }
  }
  function stepLabel(step) {
    const map = {
      queued: 'Queued', retry_queued: 'Queued for retry', publish_queued: 'Publish queued',
      discover: 'Finding a source video', download: 'Downloading source', analyze: 'Finding the hook',
      edit: 'Editing Reel', publishing: 'Publishing to Instagram', ready: 'Ready for review',
      published: 'Published', failed: 'Run failed', publish_failed: 'Publish failed',
      publish_processing_failed: 'Instagram processing failed',
    };
    return map[step] || step;
  }
  function pipelineStates(job) {
    const states = ['pending', 'pending', 'pending', 'pending', 'pending'];
    const doneThrough = (idx) => { for (let i = 0; i < idx; i += 1) states[i] = 'done'; };
    const activeAt = (idx) => { doneThrough(idx); states[idx] = 'active'; };
    if (!job) return states;
    if (job.status === 'published') return states.map(() => 'done');
    if (job.status === 'ready') { doneThrough(4); return states; }
    if (job.status === 'queued') { activeAt(job.step === 'publish_queued' ? 4 : 0); return states; }
    if (job.status === 'running') {
      if (['discover', 'download'].includes(job.step)) activeAt(0);
      else if (job.step === 'analyze') activeAt(1);
      else if (job.step === 'edit') activeAt(job.progress >= 60 ? 3 : 2);
      else if (String(job.step).startsWith('publish')) activeAt(4);
      else activeAt(0);
      return states;
    }
    if (job.status === 'failed') {
      let idx = 4;
      if (!job.output_file) {
        if (job.progress < 40) idx = 0;
        else if (job.progress < 52) idx = 1;
        else if (job.progress < 90) idx = 2;
        else idx = 4;
      }
      doneThrough(idx);
      states[idx] = 'failed';
    }
    return states;
  }

  /* ---------------- API ---------------- */
  async function api(path, options = {}) {
    const opts = { credentials: 'same-origin', ...options };
    if (opts.body !== undefined && typeof opts.body !== 'string') {
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      opts.body = JSON.stringify(opts.body);
    }
    let response;
    try {
      response = await fetch(path, opts);
    } catch {
      throw new Error('Cannot reach the server. Check your connection and try again.');
    }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (response.status === 401 && path !== '/api/login') {
      showLogin();
      throw new Error('Your session ended. Sign in again.');
    }
    if (!response.ok) throw new Error(data?.error || `Request failed (${response.status}).`);
    return data;
  }

  /* ---------------- Toast ---------------- */
  function toast(message, type = 'success') {
    const el = $('#toast');
    el.textContent = message;
    el.className = `toast show ${type === 'error' ? 'error' : type === 'info' ? 'info' : ''}`;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { el.className = 'toast'; }, 4200);
  }

  /* ---------------- Auth / boot ---------------- */
  function showLogin() {
    stopPolling();
    $('#appView').classList.add('hidden');
    $('#loginView').classList.remove('hidden');
    closeSidebar();
    $$('dialog').forEach((d) => { if (d.open) d.close(); });
    setTimeout(() => $('#loginPassword')?.focus(), 40);
  }

  async function enterApp() {
    $('#loginView').classList.add('hidden');
    $('#appView').classList.remove('hidden');
    await refreshState(true);
    switchView('dashboard', { keepScroll: true });
    window.scrollTo(0, 0);
    startPolling();
  }

  async function refreshState(forceSettings = false) {
    const data = await api('/api/state');
    state.data = data;
    applyState(forceSettings);
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(async () => {
      if (!state.data || document.hidden) return;
      try {
        const data = await api('/api/state');
        state.data = data;
        applyState(false);
      } catch {
        // The next poll or user action will retry. Auth errors show the login screen.
      }
    }, 3200);
  }
  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  /* ---------------- Navigation ---------------- */
  function switchView(view, options = {}) {
    if (!VIEW_META[view]) return;
    state.view = view;
    $$('.view').forEach((el) => el.classList.add('hidden'));
    $(`#view-${view}`)?.classList.remove('hidden');
    $$('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
    renderTopbar();
    closeSidebar();
    if (!options.keepScroll) window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  }

  function openSidebar() {
    $('#sidebar').classList.add('open');
    $('#sidebarBackdrop').classList.add('open');
    document.body.classList.add('modal-open');
  }
  function closeSidebar() {
    $('#sidebar').classList.remove('open');
    $('#sidebarBackdrop').classList.remove('open');
    if (!$('dialog[open]')) document.body.classList.remove('modal-open');
  }

  function jumpToSettings(section) {
    closeAllDialogs();
    switchView('settings', { keepScroll: true });
    setTimeout(() => {
      const target = $(`#settings-${section}`);
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      target.classList.remove('flash-focus');
      void target.offsetWidth;
      target.classList.add('flash-focus');
      setTimeout(() => target.classList.remove('flash-focus'), 1400);
    }, 70);
  }

  function closeAllDialogs() {
    $$('dialog[open]').forEach((d) => d.close());
  }

  /* ---------------- State rendering ---------------- */
  function applyState(forceSettings = false) {
    if (!state.data) return;
    renderTopbar();
    renderNavState();
    renderDashboard();
    renderLibrary();
    renderReels();
    renderHeroPhone();
    renderSettings(forceSettings);
    if ($('#previewModal').open && state.previewJobId) {
      const job = state.data.jobs.find((j) => j.id === state.previewJobId);
      if (job) fillPreview(job);
    }
  }

  function renderTopbar() {
    const meta = VIEW_META[state.view] || VIEW_META.dashboard;
    $('#pageEyebrow').textContent = meta.eyebrow;
    $('#pageTitle').textContent = meta.title;
    if (!state.data) return;
    const { checks, schedule, settings } = state.data;
    const pill = $('#livePill');
    const text = $('#livePillText');
    if (checks.canAutoPost && schedule.enabled) {
      pill.className = 'live-pill live';
      text.textContent = 'Auto-posting live';
    } else if (schedule.enabled) {
      pill.className = 'live-pill warn';
      text.textContent = settings.autoPublish ? 'Scheduled · setup needed' : 'Scheduled · publish off';
    } else {
      pill.className = 'live-pill';
      text.textContent = 'Paused';
    }
  }

  function renderNavState() {
    const d = state.data;
    const activeWork = d.stats.ready + d.stats.queued;
    const badge = $('#navReelsCount');
    badge.textContent = activeWork > 4 ? '4+' : String(activeWork);
    badge.classList.toggle('hidden', activeWork === 0);
    const allChecks = Object.values(d.checks).every(Boolean);
    $('#settingsDot').classList.toggle('hidden', allChecks);
    $$('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.view === state.view));

    const engine = $('#sidebarEngine');
    const live = d.checks.canAutoPost && d.schedule.enabled;
    engine.classList.toggle('live', live);
    if (live) {
      const daily = d.settings.dailyPostCount || 2;
      $('#engineTitle').textContent = 'Autopilot is live';
      $('#engineSub').textContent = `Up to ${daily} video${daily === 1 ? '' : 's'} daily · ${d.schedule.timezone}`;
    } else if (d.schedule.enabled) {
      $('#engineTitle').textContent = 'Scheduled, not posting';
      $('#engineSub').textContent = d.settings.autoPublish ? 'Publishing setup needed' : 'Auto-publish is off';
    } else {
      $('#engineTitle').textContent = 'Engine paused';
      $('#engineSub').textContent = 'Schedule is off';
    }
    $('#engineMeta').textContent = d.worker.working ? 'Cloud worker · Rendering now' : 'Cloud worker · Always on';
    const cloudNote = $('#cloudNoteText');
    if (cloudNote) {
      cloudNote.textContent = d.cloudBackup
        ? 'Runs in the cloud. Videos and history are saved in cloud backup.'
        : 'Runs in the cloud. Without cloud backup, a restart clears videos and history.';
    }
  }

  function renderDashboard() {
    if (!state.data) return;
    const d = state.data;
    const { checks, settings, stats, schedule } = d;

    // Hero copy varies with setup state.
    const title = $('#heroTitle');
    const sub = $('#heroSub');
    const primary = $('#heroPrimaryBtn');
    if (checks.canAutoPost && schedule.enabled) {
      title.innerHTML = 'BUILT TO RUN<br><span>WITHOUT YOU.</span>';
      sub.textContent = 'ReelPilot finds motivational hooks, edits vertical Reels, adds captions, and publishes to Instagram on schedule. Your PC can stay off.';
      primary.textContent = 'Manage automation';
    } else if (schedule.enabled) {
      title.innerHTML = 'SCHEDULED.<br><span>ONE STEP LEFT.</span>';
      sub.textContent = settings.autoPublish
        ? 'The cloud schedule is on. Finish the publishing setup so your Reels can go out on their own.'
        : 'The cloud schedule is on, but automatic publishing is off. Turn it on to let ReelPilot post without you.';
      primary.textContent = 'Finish setup';
    } else {
      title.innerHTML = 'YOUR REELS.<br><span>YOUR RULES.</span>';
      sub.textContent = 'Connect Instagram, choose your post times, and let ReelPilot run on its own in the cloud. Your PC can stay off.';
      primary.textContent = 'Start automation';
    }

    $('#statPublished').textContent = String(stats.published);
    $('#statReady').textContent = String(stats.ready);
    $('#statFailed').textContent = String(stats.failed);
    const nextEl = $('#statNext');
    const nextSub = $('#statNextSub');
    if (schedule.enabled && schedule.nextRun) {
      const parts = schedule.nextRun.label.split(', ');
      const time = parts.pop();
      const date = parts.join(', ');
      const daily = settings.dailyPostCount || 2;
      nextEl.innerHTML = `<span class="next-time">${esc(time)}</span><span class="next-date">${esc(date)}</span>`;
      nextSub.textContent = `Up to ${daily} video${daily === 1 ? '' : 's'} daily · ${schedule.timezone}`;
      nextEl.title = `${schedule.nextRun.label} (${schedule.timezone})`;
    } else if (schedule.enabled) {
      nextEl.textContent = 'Calculating…';
      nextSub.textContent = 'The scheduler will pick the next time.';
    } else {
      nextEl.textContent = 'Not scheduled';
      nextSub.textContent = 'Turn on automation in Settings';
    }

    // Checklist.
    const checkItems = $$('#checklist li');
    checkItems.forEach((li) => li.classList.toggle('done', Boolean(checks[li.dataset.check])));
    const doneCount = ['instagram', 'publicUrl', 'rights', 'schedule'].filter((key) => checks[key]).length;
    $('#checkCount').textContent = `${doneCount}/4`;
    const allDone = doneCount === 4;
    $('#checklist').classList.toggle('hidden', allDone);
    $('#checklistComplete').classList.toggle('hidden', !allDone);

    // Pipeline uses the running job, otherwise the oldest queued job, otherwise the latest job.
    const running = d.jobs.find((j) => j.status === 'running');
    const queued = [...d.jobs].filter((j) => j.status === 'queued').sort((a, b) => a.id - b.id)[0];
    const job = running || queued || d.jobs[0] || null;
    const states = pipelineStates(job);
    $$('#pipeline .pipe-step').forEach((el, index) => {
      el.classList.remove('active', 'done', 'failed');
      if (states[index] !== 'pending') el.classList.add(states[index]);
    });
    const chip = $('#pipelineStatusChip');
    const label = $('#pipelineJobLabel');
    if (!job) {
      label.textContent = 'Waiting for your first run';
      chip.className = 'status-chip neutral';
      chip.textContent = 'Idle';
    } else {
      label.textContent = `Reel #${job.id} · ${stepLabel(job.step)}`;
      const info = statusInfo(job);
      chip.className = `status-chip ${info.chip}`;
      chip.textContent = info.label;
    }
    $('#runProgressBar').style.width = `${job ? Math.max(0, Math.min(100, job.progress || 0)) : 0}%`;

    const logEl = $('#runLog');
    const jobLogs = job ? d.logs.filter((l) => l.job_id === job.id).slice(-8) : [];
    if (jobLogs.length) {
      logEl.innerHTML = jobLogs.map((l) => `<div class="log-line ${esc(l.level)}"><time>${esc(fmtClock(l.created_at))}</time>${esc(l.message)}</div>`).join('');
      if (job && ['running', 'queued'].includes(job.status)) logEl.scrollTop = logEl.scrollHeight;
    } else {
      logEl.innerHTML = '<p class="muted">Run logs will appear here.</p>';
    }

    const actions = $('#runActions');
    actions.innerHTML = renderJobActions(job, true);

    // Latest reels on dashboard.
    const latest = d.jobs.filter((j) => j.thumbUrl || j.output_file).slice(0, 4);
    const latestEl = $('#latestReels');
    if (!latest.length) {
      latestEl.innerHTML = `
        <div class="empty-card" style="grid-column: 1 / -1;">
          <div class="empty-art">◌</div>
          <h3>Your first Reel will appear here</h3>
          <p class="muted">ReelPilot finds a video and makes the Reel by itself at your scheduled times.</p>
        </div>`;
    } else {
      latestEl.innerHTML = latest.map(jobCard).join('');
    }
  }

  function renderHeroPhone() {
    const holder = $('#heroPhoneMedia');
    const latest = state.data.jobs.find((j) => j.thumbUrl && ['published', 'ready'].includes(j.status))
      || state.data.jobs.find((j) => j.thumbUrl);
    if (latest?.thumbUrl) {
      if (holder.dataset.url !== latest.thumbUrl) {
        holder.dataset.url = latest.thumbUrl;
        holder.innerHTML = `<img src="${esc(latest.thumbUrl)}" alt="Latest generated Reel">`;
      }
      return;
    }
    if (holder.dataset.url !== 'fallback') {
      holder.dataset.url = 'fallback';
      holder.innerHTML = `
        <div class="phone-fallback">
          <div>
            <div class="pf-kicker">DAILY MINDSET · EP. 01</div>
            <div class="pf-title">STOP<br>WAITING.<br><em>START TODAY.</em></div>
          </div>
          <div>
            <div class="pf-caption">YOU HAVE <b>ONE LIFE.</b></div>
            <div class="pf-progress"><span></span></div>
          </div>
        </div>`;
    }
  }

  function jobCard(job) {
    const info = statusInfo(job);
    const thumb = job.thumbUrl
      ? `<img src="${esc(job.thumbUrl)}" alt="" loading="lazy">`
      : `<div class="thumb-placeholder ${info.key === 'working' ? 'working' : ''}"><div class="tp-mark">${info.key === 'failed' ? '!' : 'RP'}</div><div class="tp-kind">${esc(info.label)}</div></div>`;
    const duration = job.clip_end && job.clip_start ? `<span class="reel-duration">${Math.round(job.clip_end - job.clip_start)}s</span>` : '';
    const play = job.mediaUrl ? `<span class="reel-play"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></span>` : '';
    const caption = job.caption ? `<p class="reel-caption">${esc(job.caption.split('\n')[0])}</p>` : '';
    const error = job.status === 'failed' && job.error ? `<p class="card-error">${esc(job.error)}</p>` : '';
    return `
      <article class="reel-card">
        <div class="reel-thumb" data-preview="${job.id}" role="button" tabindex="0" aria-label="Preview Reel ${job.id}">
          ${thumb}
          <span class="reel-status ${info.key}">${esc(info.label)}</span>
          ${play}
          ${duration}
        </div>
        <div class="reel-body">
          <h4 class="reel-title">${esc(job.source_title || 'Untitled source')}</h4>
          <div class="reel-meta"><span>${esc(job.source_channel || 'Video source')}</span><span>·</span><span>${esc(fmtDate(job.created_at))}</span></div>
          ${caption}
          ${error}
          <div class="reel-actions">${renderJobActions(job, false)}</div>
        </div>
      </article>`;
  }

  function renderJobActions(job, compact) {
    if (!job) return '';
    const { checks } = state.data;
    const info = statusInfo(job);
    const btn = compact ? 'btn btn-ghost btn-small' : 'btn btn-ghost btn-tiny';
    const btnPrimary = compact ? 'btn btn-primary btn-small' : 'btn btn-primary btn-tiny';
    const parts = [];
    if (job.mediaUrl) parts.push(`<button class="${btn}" data-preview="${job.id}">Preview</button>`);
    if (job.status === 'ready') {
      if (checks.canPublish) parts.push(`<button class="${btnPrimary}" data-publish-job="${job.id}">Publish now</button>`);
      else if (!compact) parts.push(`<button class="${btn}" data-settings-jump="publishing">Set up to post</button>`);
    } else if (job.status === 'failed') {
      if (job.output_file && checks.canPublish) parts.push(`<button class="${btnPrimary}" data-publish-job="${job.id}">Publish now</button>`);
      parts.push(`<button class="${btn}" data-retry-job="${job.id}">Retry</button>`);
    } else if (job.status === 'published') {
      if (job.permalink) parts.push(`<a class="${btnPrimary}" href="${safeUrl(job.permalink)}" target="_blank" rel="noopener">Open on Instagram</a>`);
    } else if (job.status === 'running' || job.status === 'queued') {
      if (!compact) parts.push(`<span class="muted" style="font-size:11px;align-self:center">${esc(stepLabel(job.step))}…</span>`);
    }
    if (!parts.length && job.status === 'published') parts.push(`<span class="muted" style="font-size:11px;align-self:center">Published ${esc(fmtDate(job.published_at || job.updated_at))}</span>`);
    if (!parts.length && compact && job.status !== 'failed') parts.push(`<span class="muted" style="font-size:11px">${esc(info.label)}</span>`);
    return parts.join('');
  }

  function renderLibrary() {
    const list = $('#libraryList');
    if (!list || !state.data) return;
    const items = state.data.library || [];
    if (!items.length) {
      list.innerHTML = '<p class="muted" style="margin-top:12px">The base is empty. Add an MP4 video above.</p>';
      return;
    }
    list.innerHTML = items.map((item) => {
      const dur = Math.round(item.duration || 0);
      const left = Math.max(0, dur - Math.round(item.usedUntil || 0));
      const sizeMb = (item.size || 0) / 1024 / 1024;
      const status = item.status === 'processing'
        ? 'Making Reels now…'
        : `Waiting · about ${Math.max(1, Math.floor(left / 30))} Reels left in it`;
      return `<div class="library-item" style="display:flex;gap:12px;align-items:center;justify-content:space-between;padding:10px 0;border-top:1px solid rgba(0,0,0,.08)">
        <div><b>${esc(item.name)}</b><div class="muted" style="font-size:13px">${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, '0')} · ${sizeMb.toFixed(1)} MB · ${item.reelsMade || 0} Reels made · ${esc(status)}</div></div>
        ${item.status === 'processing' ? '' : `<button class="btn btn-ghost" data-delete-library="${item.id}">Remove</button>`}
      </div>`;
    }).join('');
  }

  function renderReels() {
    if (!state.data) return;
    const all = state.data.jobs;
    const filtered = all.filter((job) => {
      if (state.filter === 'all') return true;
      if (state.filter === 'working') return ['queued', 'running'].includes(job.status);
      return job.status === state.filter;
    });
    const list = $('#reelsList');
    const empty = $('#reelsEmpty');
    list.innerHTML = filtered.map(jobCard).join('');
    list.classList.toggle('hidden', filtered.length === 0);
    empty.classList.toggle('hidden', filtered.length > 0);
    if (!filtered.length) {
      const texts = {
        all: ['No Reels here yet', 'ReelPilot makes Reels by itself at your scheduled times. New Reels appear here.', false],
        published: ['Nothing published yet', 'Connect Instagram and publish a Reel to see it here.', false],
        ready: ['No Reels waiting', 'Finished Reels that are not posted yet show up here.', false],
        failed: ['No failed runs', 'Everything is working. Failed runs would show up here.', false],
        working: ['Nothing in the queue', 'Scheduled runs show up here while they work.', false],
      };
      const [title, sub] = texts[state.filter] || texts.all;
      empty.innerHTML = `
        <div class="empty-art">${state.filter === 'failed' ? '✓' : '◌'}</div>
        <h3>${esc(title)}</h3>
        <p class="muted">${esc(sub)}</p>`;
    }
  }

  /* ---------------- Preview modal ---------------- */
  function openPreview(jobId) {
    const job = state.data.jobs.find((j) => j.id === jobId);
    if (!job) return;
    state.previewJobId = jobId;
    fillPreview(job);
    const modal = $('#previewModal');
    if (!modal.open) modal.showModal();
    document.body.classList.add('modal-open');
  }

  function fillPreview(job) {
    const info = statusInfo(job);
    const player = $('#previewPlayer');
    if (job.mediaUrl) {
      if (player.dataset.src !== job.mediaUrl) {
        player.dataset.src = job.mediaUrl;
        player.innerHTML = `<video controls playsinline preload="metadata" ${job.thumbUrl ? `poster="${esc(job.thumbUrl)}"` : ''} src="${esc(job.mediaUrl)}"></video>`;
      }
    } else {
      player.dataset.src = '';
      player.innerHTML = `<div class="preview-empty"><div class="tp-mark">${info.key === 'failed' ? '!' : 'RP'}</div><b>${esc(info.label)}</b><span>${esc(stepLabel(job.step))}. The video will appear when the edit is finished.</span></div>`;
    }

    const { checks, settings } = state.data;
    const clip = job.clip_start != null && job.clip_end != null
      ? `${fmtTime(job.clip_start)} – ${fmtTime(job.clip_end)} (${Math.round(job.clip_end - job.clip_start)}s)`
      : '—';
    const warnings = (job.warnings || []).map((w) => `<div>• ${esc(w)}</div>`).join('');
    let actions = '';
    if (job.status === 'ready') {
      if (checks.canPublish) {
        actions += `<button class="btn btn-primary" data-publish-job="${job.id}">Publish now</button>`;
      } else {
        actions += `<button class="btn btn-primary" data-settings-jump="publishing">Finish setup to publish</button>`;
      }
    } else if (job.status === 'failed') {
      if (job.output_file && checks.canPublish) actions += `<button class="btn btn-primary" data-publish-job="${job.id}">Publish now</button>`;
      actions += `<button class="btn btn-ghost" data-retry-job="${job.id}">${job.output_file ? 'Retry publish' : 'Retry run'}</button>`;
    } else if (job.status === 'published' && job.permalink) {
      actions += `<a class="btn btn-primary" href="${safeUrl(job.permalink)}" target="_blank" rel="noopener">Open on Instagram ↗</a>`;
    }
    if (job.caption) actions += `<button class="btn btn-ghost" data-copy-caption>Copy caption</button>`;

    let note = '';
    if (job.status === 'ready') {
      if (!checks.canPublish) {
        note = `Publishing still needs ${esc(listNames(missingPublishItems(checks)))}. You can publish this Reel later from the library.`;
      } else if (!settings.autoPublish) {
        note = 'Auto-publish is off in Settings. This Reel will stay here until you publish it.';
      }
    } else if (['running', 'queued'].includes(job.status)) {
      note = 'This Reel is still being made. This window updates by itself.';
    }

    $('#previewInfo').innerHTML = `
      <span class="status-chip ${info.chip}">${esc(info.label)}</span>
      <h3>${esc(job.source_title || `Reel #${job.id}`)}</h3>
      <div class="preview-sub">
        <span>${esc(job.source_channel || 'Video source')}</span><span>·</span><span>${esc(fmtDate(job.created_at))}</span>
        ${job.source_url ? `<span>·</span><a href="${safeUrl(job.source_url)}" target="_blank" rel="noopener" style="color:var(--accent)">Source ↗</a>` : ''}
      </div>
      ${job.caption ? `
        <div class="preview-block">
          <div class="preview-block-head"><span>Instagram caption</span></div>
          <div class="caption-box">${esc(job.caption)}</div>
        </div>` : ''}
      <div class="preview-stats">
        <div class="preview-stat"><b>Clip window</b>${esc(clip)}</div>
        ${job.hook_text ? `<div class="preview-stat"><b>Hook card</b>${esc(job.hook_text)}</div>` : ''}
        ${job.published_at ? `<div class="preview-stat"><b>Published</b>${esc(fmtDate(job.published_at))}</div>` : ''}
      </div>
      ${job.highlight_reason ? `<p class="preview-note"><b style="color:#aab1b9">Why this moment:</b> ${esc(job.highlight_reason)}</p>` : ''}
      ${job.error ? `<div class="preview-error">${esc(job.error)}</div>` : ''}
      ${warnings ? `<div class="preview-warning">${warnings}</div>` : ''}
      <div class="preview-actions">${actions}</div>
      ${note ? `<p class="preview-note">${note}</p>` : ''}`;
  }

  function confirmMaybePublished(id) {
    const job = state.data && state.data.jobs.find((j) => j.id === id);
    if (!job || !job.publishUncertain) return true;
    return window.confirm('An earlier publish of this Reel failed or was interrupted. It may already be on Instagram. Check Instagram first. Publish again anyway?');
  }

  async function publishJob(id, button) {
    if (!confirmMaybePublished(id)) return;
    if (button) button.disabled = true;
    try {
      await api(`/api/jobs/${id}/publish`, { method: 'POST', body: { confirm: true } });
      toast('Publishing queued.', 'info');
      await refreshState(false);
    } catch (error) {
      toast(error.message, 'error');
      if (button) button.disabled = false;
    }
  }

  async function retryJob(id, button) {
    if (!confirmMaybePublished(id)) return;
    if (button) button.disabled = true;
    try {
      await api(`/api/jobs/${id}/retry`, { method: 'POST', body: { confirm: true } });
      toast('Retry queued.', 'info');
      await refreshState(false);
    } catch (error) {
      toast(error.message, 'error');
      if (button) button.disabled = false;
    }
  }

  /* ---------------- Settings ---------------- */
  function buildTimezoneOptions() {
    const select = $('#f-timezone');
    let zones = [];
    try {
      zones = Intl.supportedValuesOf('timezone');
    } catch {
      zones = [];
    }
    if (!Array.isArray(zones) || !zones.length) {
      zones = ['UTC', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Singapore', 'Australia/Sydney'];
    }
    const list = zones.includes('UTC') ? zones : ['UTC', ...zones];
    select.innerHTML = list.map((zone) => `<option value="${esc(zone)}">${esc(zone.replace(/_/g, ' '))}</option>`).join('');
  }

  function inSettingsView() {
    return state.view === 'settings';
  }

  function markDirty(dirty = true) {
    state.settingsDirty = dirty;
    const info = $('#saveState');
    info.textContent = dirty ? 'Unsaved changes' : 'All changes saved';
    info.classList.toggle('dirty', dirty);
    $('#savebarNote').textContent = dirty ? 'You have unsaved changes. Save to apply them.' : 'Saved settings apply to the next run.';
  }

  function updateSegment(groupId, value) {
    $$(`#${groupId} button`).forEach((btn) => btn.classList.toggle('active', btn.dataset.value === value));
  }

  function updateScheduleNoteFromForm() {
    const enabled = $('#f-scheduleEnabled').checked;
    const tz = $('#f-timezone').value;
    const count = Math.round(Number($('#f-dailyPostCount').value)) || 3;
    const continuous = $('#f-continuousProduction').checked;
    const interval = Math.round(Number($('#f-productionIntervalMinutes').value)) || 15;
    const reserve = Math.round(Number($('#f-reserveTarget').value)) || 30;
    $('#continuousNote').textContent = continuous ? `On — keeps ${reserve} Reels in reserve, posts at post times` : 'Off — Reels are made at post times only';
    $('#masterSwitchNote').textContent = enabled
      ? `On — up to ${count} video${count === 1 ? '' : 's'} per day at post times, ${tz}`
      : 'Off — nothing runs on its own';
  }

  function renderTimeChips() {
    const holder = $('#timeChips');
    holder.innerHTML = state.formTimes.map((time) => `
      <span class="time-chip">${esc(time)}<button type="button" data-remove-time="${esc(time)}" aria-label="Remove ${esc(time)}">×</button></span>`).join('');
  }

  function renderSettings(force = false) {
    if (!state.data) return;
    if (state.settingsDirty && !force) {
      if (inSettingsView()) updateScheduleNoteFromForm();
      return;
    }
    const s = state.data.settings;
    $('#f-niche').value = s.niche || '';
    $('#f-queries').value = s.queries || '';
    $('#f-channels').value = s.channels || '';
    $('#f-sourceLinks').value = s.sourceLinks || '';
    $('#f-telegramChannels').value = s.telegramChannels || '';
    const remaining = state.data.sourceQueueRemaining || 0;
    $('#sourceQueueStatus').textContent = remaining
      ? `${remaining} link${remaining === 1 ? '' : 's'} waiting. Each run uses the first one.`
      : 'No links waiting. Runs search public sources.';
    $('#f-clipMin').value = s.clipMin;
    $('#f-clipMax').value = s.clipMax;
    const langSelect = $('#f-captionLanguage');
    if (![...langSelect.options].some((o) => o.value === s.captionLanguage)) {
      const opt = document.createElement('option');
      opt.value = s.captionLanguage;
      opt.textContent = s.captionLanguage;
      langSelect.appendChild(opt);
    }
    langSelect.value = s.captionLanguage || 'en';
    $('#f-hookWords').value = s.hookWords || '';
    $('#f-zoomEffect').checked = Boolean(s.zoomEffect);
    $('#f-colorEffect').checked = Boolean(s.colorEffect);
    $('#f-flashEffect').checked = Boolean(s.flashEffect);
    $('#f-showHook').checked = Boolean(s.showHook);
    $('#f-burnCaptions').checked = Boolean(s.burnCaptions);
    $('#f-captionCta').value = s.captionCta || '';
    $('#f-hashtags').value = s.hashtags || '';
    $('#f-addCredit').checked = Boolean(s.addCredit);
    $('#f-scheduleEnabled').checked = Boolean(s.scheduleEnabled);
    $('#f-dailyPostCount').value = s.dailyPostCount || 3;
    $('#f-continuousProduction').checked = Boolean(s.continuousProduction);
    $('#f-productionIntervalMinutes').value = s.productionIntervalMinutes || 15;
    $('#f-reserveTarget').value = s.reserveTarget || 30;
    $('#f-timezone').value = s.timezone || 'UTC';
    $('#f-autoPublish').checked = Boolean(s.autoPublish);
    $('#f-shareToFeed').checked = Boolean(s.shareToFeed);
    $('#f-rightsConfirmed').checked = Boolean(s.rightsConfirmed);
    $('#f-igUserId').value = s.igUserId || '';
    const tokenInput = $('#f-igAccessToken');
    tokenInput.value = '';
    tokenInput.placeholder = s.hasIgToken ? 'Saved — type to replace' : 'Paste token';
    $('#igTokenStatus').textContent = s.hasIgToken ? 'Token saved securely. Leave blank to keep it.' : 'No token saved yet.';
    $('#f-uploadPostUser').value = s.uploadPostUser || '';
    const uploadPostKeyInput = $('#f-uploadPostApiKey');
    uploadPostKeyInput.value = '';
    uploadPostKeyInput.placeholder = s.hasUploadPostKey ? 'Saved — type to replace' : 'Paste API key';
    $('#uploadPostKeyStatus').textContent = s.hasUploadPostKey
      ? 'API key saved securely. Leave blank to keep it.'
      : 'No API key saved yet. Create one at upload-post.com → API Keys.'; 
    $('#f-proxyUrl').value = s.proxyUrl || '';
    const cookieInput = $('#f-ytCookies');
    cookieInput.value = '';
    cookieInput.placeholder = s.hasYtCookies ? 'Cookies saved. Paste a new cookies.txt only to replace them.' : 'Paste the contents of cookies.txt';
    $('#ytCookieStatus').textContent = s.hasYtCookies ? 'Cookies saved securely. They are used only for yt-dlp downloads.' : 'No cookies saved. Optional, but often needed on cloud servers.';
    $('#clearCookiesBtn').classList.toggle('hidden', !s.hasYtCookies);
    const igConnected = Boolean(s.hasIgToken || s.hasUploadPostKey || s.igUserId || s.uploadPostUser);
    $('#disconnectIgBtn').classList.toggle('hidden', !igConnected);
    const resultEl = $('#igTestResult');
    resultEl.textContent = '';
    resultEl.className = 'inline-result';

    state.clearCookies = false;
    state.zoomIntensity = s.zoomIntensity || 'medium';
    updateSegment('zoomIntensitySeg', state.zoomIntensity);

    state.formTimes = [...(s.scheduleTimes || [])];
    renderTimeChips();
    updateScheduleNoteFromForm();
    markDirty(false);

    // First visit: use the browser's time zone instead of UTC, and let the user save it.
    if (!state.tzInitDone && !state.settingsDirty && s.timezone === 'UTC') {
      state.tzInitDone = true;
      try {
        const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (browserZone && browserZone !== 'UTC' && [...$('#f-timezone').options].some((o) => o.value === browserZone)) {
          $('#f-timezone').value = browserZone;
          updateScheduleNoteFromForm();
          markDirty(true);
        }
      } catch {
        // Keep UTC when the browser cannot report a zone.
      }
    }
  }

  function collectSettings() {
    const val = (id) => $(`#${id}`).value;
    const checked = (id) => $(`#${id}`).checked;
    const payload = {
      niche: val('f-niche'),
      queries: val('f-queries'),
      channels: val('f-channels'),
      sourceLinks: val('f-sourceLinks'),
      telegramChannels: val('f-telegramChannels'),
      clipMin: Number(val('f-clipMin')),
      clipMax: Number(val('f-clipMax')),
      captionLanguage: val('f-captionLanguage'),
      hookWords: val('f-hookWords'),
      zoomEffect: checked('f-zoomEffect'),
      colorEffect: checked('f-colorEffect'),
      flashEffect: checked('f-flashEffect'),
      showHook: checked('f-showHook'),
      burnCaptions: checked('f-burnCaptions'),
      zoomIntensity: state.zoomIntensity,
      captionCta: val('f-captionCta'),
      hashtags: val('f-hashtags'),
      addCredit: checked('f-addCredit'),
      scheduleEnabled: checked('f-scheduleEnabled'),
      dailyPostCount: Number(val('f-dailyPostCount')),
      continuousProduction: checked('f-continuousProduction'),
      productionIntervalMinutes: Number(val('f-productionIntervalMinutes')),
      reserveTarget: Number(val('f-reserveTarget')),
      scheduleTimes: state.formTimes,
      timezone: val('f-timezone'),
      autoPublish: checked('f-autoPublish'),
      shareToFeed: checked('f-shareToFeed'),
      rightsConfirmed: checked('f-rightsConfirmed'),
      igUserId: val('f-igUserId'),
      uploadPostUser: val('f-uploadPostUser'),
      proxyUrl: val('f-proxyUrl'),
    };
    const token = val('f-igAccessToken').trim();
    if (token) payload.igAccessToken = token;
    const uploadPostKey = val('f-uploadPostApiKey').trim();
    if (uploadPostKey) payload.uploadPostApiKey = uploadPostKey;
    const cookies = val('f-ytCookies').trim();
    if (cookies) payload.ytCookies = cookies;
    if (state.clearCookies && !cookies) payload.clearYtCookies = true;
    return payload;
  }

  async function saveSettings() {
    if (state.saving) return;
    state.saving = true;
    const buttons = [$('#saveSettingsTop'), $('#saveSettingsBottom')];
    buttons.forEach((btn) => { if (btn) { btn.classList.add('loading'); btn.disabled = true; } });
    try {
      const res = await api('/api/settings', { method: 'PUT', body: collectSettings() });
      state.data = res.state;
      state.settingsDirty = false;
      state.clearCookies = false;
      applyState(true);
      const live = res.state.checks.canAutoPost && res.state.schedule.enabled;
      toast(live ? 'Settings saved. Autopilot is live.' : 'Settings saved.', 'success');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      state.saving = false;
      buttons.forEach((btn) => { if (btn) { btn.classList.remove('loading'); btn.disabled = false; } });
    }
  }

  async function disconnectInstagram() {
    if (!confirm('Disconnect Instagram? Saved keys and profile name will be removed and auto-posting will turn off.')) return;
    try {
      const res = await api('/api/settings', { method: 'PUT', body: { disconnectInstagram: true } });
      state.data = res.state;
      state.settingsDirty = false;
      applyState(true);
      toast('Instagram disconnected. Reels will not be posted.', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function testInstagram() {
    const btn = $('#testIgBtn');
    const resultEl = $('#igTestResult');
    if (state.settingsDirty) {
      toast('Save changes first, then test the connection.', 'info');
      return;
    }
    btn.classList.add('loading');
    btn.disabled = true;
    resultEl.textContent = 'Testing…';
    resultEl.className = 'inline-result';
    try {
      const result = await api('/api/test-instagram', { method: 'POST' });
      resultEl.textContent = result.username ? `Connected as @${result.username}` : 'Connection works.';
      resultEl.className = 'inline-result';
      toast(result.username ? `Instagram connection works: @${result.username}` : 'Instagram connection works.', 'success');
    } catch (error) {
      resultEl.textContent = error.message;
      resultEl.className = 'inline-result error';
    } finally {
      btn.classList.remove('loading');
      btn.disabled = false;
    }
  }

  function addTime() {
    const input = $('#timeInput');
    const raw = input.value;
    const match = /^(\d{2}):(\d{2})$/.exec(raw);
    if (!match) return toast('Pick a valid time first.', 'error');
    if (state.formTimes.includes(raw)) return toast('That time is already added.', 'info');
    if (state.formTimes.length >= 8) return toast('Use no more than 8 post times per day.', 'error');
    state.formTimes = [...state.formTimes, raw].sort();
    renderTimeChips();
    updateScheduleNoteFromForm();
    markDirty(true);
  }

  /* ---------------- Event wiring ---------------- */
  function bindEvents() {
    $('#loginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const btn = $('#loginSubmit');
      const errorEl = $('#loginError');
      errorEl.classList.add('hidden');
      btn.classList.add('loading');
      btn.querySelector('span').textContent = 'Signing in…';
      try {
        await api('/api/login', { method: 'POST', body: { password: $('#loginPassword').value } });
        $('#loginPassword').value = '';
        await enterApp();
      } catch (error) {
        errorEl.textContent = error.message;
        errorEl.classList.remove('hidden');
      } finally {
        btn.classList.remove('loading');
        btn.querySelector('span').textContent = 'Open dashboard';
      }
    });

    $('#togglePassword').addEventListener('click', () => {
      const input = $('#loginPassword');
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      $('#togglePassword').textContent = show ? 'Hide' : 'Show';
    });

    $('#logoutBtn').addEventListener('click', async () => {
      try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
      state.data = null;
      showLogin();
    });

    // Delegated clicks.
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const viewBtn = target.closest('[data-view]');
      if (viewBtn) { switchView(viewBtn.dataset.view); return; }

      const closeBtn = target.closest('[data-close]');
      if (closeBtn) { $(`#${closeBtn.dataset.close}`)?.close(); return; }

      const jumpBtn = target.closest('[data-settings-jump]');
      if (jumpBtn) { jumpToSettings(jumpBtn.dataset.settingsJump); return; }

      const previewBtn = target.closest('[data-preview]');
      if (previewBtn) { openPreview(Number(previewBtn.dataset.preview)); return; }

      const publishBtn = target.closest('[data-publish-job]');
      if (publishBtn) { publishJob(Number(publishBtn.dataset.publishJob), publishBtn); return; }

      const retryBtn = target.closest('[data-retry-job]');
      if (retryBtn) { retryJob(Number(retryBtn.dataset.retryJob), retryBtn); return; }

      const copyBtn = target.closest('[data-copy-caption]');
      if (copyBtn) {
        const job = state.data?.jobs.find((j) => j.id === state.previewJobId);
        if (job?.caption) {
          navigator.clipboard?.writeText(job.caption).then(() => toast('Caption copied.', 'success')).catch(() => toast('Could not copy the caption.', 'error'));
        }
        return;
      }

      const removeTime = target.closest('[data-remove-time]');
      if (removeTime) {
        state.formTimes = state.formTimes.filter((t) => t !== removeTime.dataset.removeTime);
        renderTimeChips();
        updateScheduleNoteFromForm();
        markDirty(true);
        return;
      }

      const filterBtn = target.closest('[data-filter]');
      if (filterBtn) {
        state.filter = filterBtn.dataset.filter;
        $$('#reelFilters .filter').forEach((btn) => btn.classList.toggle('active', btn === filterBtn));
        renderReels();
        return;
      }

      const segBtn = target.closest('#zoomIntensitySeg button');
      if (segBtn) {
        state.zoomIntensity = segBtn.dataset.value;
        updateSegment('zoomIntensitySeg', state.zoomIntensity);
        markDirty(true);
        return;
      }

    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target;
      if (target instanceof Element && target.matches('[data-preview]')) {
        event.preventDefault();
        openPreview(Number(target.dataset.preview));
      }
    });

    $('#menuBtn').addEventListener('click', openSidebar);
    $('#sidebarClose').addEventListener('click', closeSidebar);
    $('#sidebarBackdrop').addEventListener('click', closeSidebar);

    document.addEventListener('input', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('#view-settings') && target.id !== 'timeInput') {
        if (!state.settingsDirty) markDirty(true);
        if (['f-scheduleEnabled', 'f-timezone', 'f-dailyPostCount', 'f-continuousProduction', 'f-productionIntervalMinutes', 'f-reserveTarget'].includes(target.id)) updateScheduleNoteFromForm();
      }
    });
    document.addEventListener('change', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('#view-settings') && target.id !== 'timeInput') {
        if (!state.settingsDirty) markDirty(true);
        if (['f-scheduleEnabled', 'f-timezone', 'f-dailyPostCount', 'f-continuousProduction', 'f-productionIntervalMinutes', 'f-reserveTarget'].includes(target.id)) updateScheduleNoteFromForm();
      }
    });

    $('#addTimeBtn').addEventListener('click', addTime);
    $('#timeInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        addTime();
      }
    });

    $('#saveSettingsTop').addEventListener('click', saveSettings);
    $('#saveSettingsBottom').addEventListener('click', saveSettings);
    $('#testIgBtn').addEventListener('click', testInstagram);
    $('#disconnectIgBtn').addEventListener('click', disconnectInstagram);

    $('#clearCookiesBtn').addEventListener('click', () => {
      if (!state.data?.settings.hasYtCookies) return;
      state.clearCookies = true;
      $('#clearCookiesBtn').classList.add('hidden');
      $('#ytCookieStatus').textContent = 'Saved cookies will be removed when you save.';
      $('#f-ytCookies').value = '';
      markDirty(true);
    });

    $('#heroPrimaryBtn').addEventListener('click', () => switchView('settings'));

    const libraryUploadBtn = $('#libraryUploadBtn');
    if (libraryUploadBtn) {
      libraryUploadBtn.addEventListener('click', async () => {
        const status = $('#libraryStatus');
        const files = $('#libraryFiles')?.files;
        if (!files || !files.length) {
          toast('Choose at least one MP4 video.', 'error');
          return;
        }
        libraryUploadBtn.disabled = true;
        try {
          for (let i = 0; i < files.length; i += 1) {
            const file = files[i];
            if (!/\.mp4$/i.test(file.name)) {
              throw new Error(`"${file.name}" is not an MP4 video. Only MP4 is accepted.`);
            }
            status.textContent = `Uploading ${i + 1} of ${files.length}: ${file.name} (${(file.size / 1024 / 1024).toFixed(0)} MB). Large files take time. Keep this page open...`;
            let response;
            try {
              response = await fetch('/api/library/upload', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': file.type || 'video/mp4', 'X-Filename': file.name },
                body: file,
              });
            } catch (err) {
              throw new Error(`Upload of "${file.name}" failed: ${err?.message || 'network error'}.`);
            }
            if (!response.ok) {
              let data = null;
              try { data = await response.json(); } catch {}
              throw new Error(data?.error || `Upload of "${file.name}" failed (${response.status}).`);
            }
          }
          status.textContent = 'Added to the base. Reels start automatically.';
          toast('Video added to the base.', 'success');
          if ($('#libraryFiles')) $('#libraryFiles').value = '';
          await refreshState();
        } catch (error) {
          status.textContent = '';
          toast(error.message || 'Upload failed.', 'error');
        } finally {
          libraryUploadBtn.disabled = false;
        }
      });
    }
    const libraryList = $('#libraryList');
    if (libraryList) {
      libraryList.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-delete-library]');
        if (!button) return;
        if (!confirm('Remove this video from the base? Its file is deleted.')) return;
        try {
          await api(`/api/library/${button.dataset.deleteLibrary}`, { method: 'DELETE' });
          await refreshState();
          toast('Video removed.', 'success');
        } catch (error) {
          toast(error.message || 'Could not remove the video.', 'error');
        }
      });
    }

    const batchRunBtn = $('#batchRunBtn');
    if (batchRunBtn) {
      batchRunBtn.addEventListener('click', async () => {
        const status = $('#batchStatus');
        const publish = $('#batchPublish')?.checked === true;
        const linksText = $('#batchLinks')?.value || '';
        const links = linksText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const files = $('#batchFiles')?.files;
        if (!links.length && (!files || !files.length)) {
          toast('Add at least one link or video.', 'error');
          return;
        }
        batchRunBtn.disabled = true;
        status.textContent = 'Queueing...';
        try {
          if (links.length) {
            await api('/api/batch', { method: 'POST', body: { sources: links, publish } });
          }
          if (files && files.length) {
            for (let i = 0; i < files.length; i += 1) {
              const file = files[i];
              status.textContent = `Uploading ${i + 1} of ${files.length}: ${file.name} (large files take a few minutes)...`;
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 900000);
              let response;
              try {
                response = await fetch(`/api/upload-video?publish=${publish ? '1' : '0'}`, {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': file.name },
                  body: file,
                  signal: controller.signal,
                });
              } catch (err) {
                clearTimeout(timer);
                if (err && err.name === 'AbortError') throw new Error(`Upload of "${file.name}" timed out. Try a smaller file or a faster connection.`);
                throw new Error(`Upload of "${file.name}" failed: ${err?.message || 'network error'}.`);
              }
              clearTimeout(timer);
              if (!response.ok) {
                let data = null;
                try { data = await response.json(); } catch {}
                throw new Error(data?.error || `Upload of "${file.name}" failed (${response.status}).`);
              }
            }
          }
          status.textContent = 'Queued. Reels will appear below.';
          toast('Batch queued. Reels will render and upload by themselves.', 'success');
          if ($('#batchLinks')) $('#batchLinks').value = '';
          if ($('#batchFiles')) $('#batchFiles').value = '';
          await refreshState();
        } catch (error) {
          status.textContent = '';
          toast(error.message || 'Batch failed.', 'error');
        } finally {
          batchRunBtn.disabled = false;
        }
      });
    }

    // Close dialogs when the backdrop is clicked, and keep body scroll in sync.
    $$('dialog.modal').forEach((dialog) => {
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
      });
      dialog.addEventListener('close', () => {
        if (dialog.id === 'previewModal') {
          state.previewJobId = null;
          const video = $('#previewPlayer video');
          if (video) video.pause();
          $('#previewPlayer').dataset.src = '';
          $('#previewPlayer').innerHTML = '';
        }
        if (!$('dialog[open]')) document.body.classList.remove('modal-open');
      });
    });
  }

  async function init() {
    buildTimezoneOptions();
    bindEvents();
    try {
      const me = await api('/api/me');
      if (me.authenticated) await enterApp();
      else showLogin();
    } catch {
      showLogin();
    }
    state.authChecked = true;
  }

  init();
})();
