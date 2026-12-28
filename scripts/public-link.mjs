#!/usr/bin/env node
// Keeps ReelPilot's public link alive on a machine without a fixed URL.
// It runs a free Cloudflare quick tunnel and saves the current link in the app config,
// so publishing and the dashboard always use a link that answers.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { getConfig, saveConfig } from '../src/settings.js';

const PORT = process.env.PORT || '3002';
const LOCAL = `http://127.0.0.1:${PORT}`;
const BIN = process.env.CLOUDFLARED_BIN || 'cloudflared';
const PID_FILE = process.env.CLOUDFLARED_PID_FILE || '/tmp/cloudflared.pid';
const TUNNEL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const CHECK_MS = 15000;
const FAILS_BEFORE_RESTART = 3;

let child = null;
let currentUrl = '';
let fails = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

async function healthy(base) {
  if (!base) return false;
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(10000) });
    return res.ok;
  } catch {
    return false;
  }
}

function saveUrl(url) {
  if (currentUrl === url) return;
  currentUrl = url;
  const config = getConfig();
  saveConfig({ ...config, publicBaseUrl: url });
  log(`Public link: ${url}`);
}

function stopTunnel() {
  if (child) {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    child = null;
  }
  // Stop a tunnel left behind by an earlier run.
  try {
    const oldPid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (oldPid && oldPid !== process.pid) process.kill(oldPid, 'SIGTERM');
  } catch { /* no old tunnel */ }
}

function startTunnel() {
  stopTunnel();
  return new Promise((resolve) => {
    const proc = spawn(BIN, ['tunnel', '--no-autoupdate', '--url', LOCAL], { stdio: ['ignore', 'pipe', 'pipe'] });
    child = proc;
    try { fs.writeFileSync(PID_FILE, String(proc.pid)); } catch { /* ignore */ }
    const done = (url) => {
      clearTimeout(timer);
      proc.stdout.off('data', onData);
      proc.stderr.off('data', onData);
      resolve(url);
    };
    const onData = (buf) => {
      const match = TUNNEL_RE.exec(String(buf));
      if (match) done(match[0]);
    };
    const timer = setTimeout(() => done(''), 45000);
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', () => { if (child === proc) child = null; });
  });
}

async function check() {
  const url = currentUrl || getConfig().publicBaseUrl || '';
  if (await healthy(url)) {
    fails = 0;
    saveUrl(url);
    return;
  }
  fails += 1;
  if (fails < FAILS_BEFORE_RESTART) return;
  fails = 0;
  log('Link is down. Starting a new tunnel.');
  const fresh = await startTunnel();
  if (!fresh) {
    log('Could not start a tunnel. Will retry.');
    return;
  }
  saveUrl(fresh);
  for (let i = 0; i < 10; i += 1) {
    await sleep(3000);
    if (await healthy(fresh)) {
      log('Link is up.');
      return;
    }
  }
  log('New link does not answer yet. Will check again.');
}

if (!(await healthy(getConfig().publicBaseUrl))) {
  currentUrl = '';
  fails = FAILS_BEFORE_RESTART - 1; // Replace the dead link on the first check.
} else {
  currentUrl = getConfig().publicBaseUrl;
  log(`Link is up: ${currentUrl}`);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => { stopTunnel(); process.exit(0); });
}

while (true) {
  try { await check(); } catch (err) { log(`Check failed: ${err.message}`); }
  await sleep(CHECK_MS);
}
