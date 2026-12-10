// Singleton-listener coordination. One slack-listen daemon per machine
// owns the Socket Mode connection and writes shaped+enriched events to
// events.jsonl; every MCP server boot + every per-agent stream binary
// uses ensureRunning() to bring it up if it's not already alive.
//
// Liveness is decided by heartbeat freshness alone (singleton touches
// listener.heartbeat every 10s; we consider it alive if mtime < 30s).
// listener.pid is informational. spawn.lock prevents concurrent
// double-spawns when several MCP boots see a stale heartbeat at once.
//
// All files live in the same per-user runtime dir as tokens.env and
// recent-sends.jsonl: $XDG_RUNTIME_DIR/slack-mcp/ (or /tmp/...-<uid>/). Each
// profile has its own listener, in profiles/<name>/ for a named profile. The
// profile argument defaults to SLACK_PROFILE, which is how the daemon and the
// stream binary pick theirs.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { envProfile } from './config.mjs';
import { runtimeDir } from './runtime-dir.mjs';

export const HEARTBEAT_TTL_MS = 30_000;
export const HEARTBEAT_TICK_MS = 10_000;
const FIRST_HEARTBEAT_WAIT_MS = 1500;
const SPAWN_LOCK_TIMEOUT_MS = 2000;
const HEARTBEAT_POLL_MS = 50;

const __filename = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = path.resolve(path.dirname(__filename), '..');
export const SINGLETON_LISTENER_PATH = path.join(PACKAGE_ROOT, 'scripts', 'slack-listen.mjs');

export function heartbeatPath(profile) { return path.join(runtimeDir(profile), 'listener.heartbeat'); }
export function pidFilePath(profile) { return path.join(runtimeDir(profile), 'listener.pid'); }
export function spawnLockPath(profile) { return path.join(runtimeDir(profile), 'listener.spawn.lock'); }
export function listenerLogPath(profile) { return path.join(runtimeDir(profile), 'listener.log'); }
export function eventsPath(profile) { return path.join(runtimeDir(profile), 'events.jsonl'); }
export function eventsRotatedPath(profile) { return path.join(runtimeDir(profile), 'events.1.jsonl'); }
export function streamHeartbeatDir(profile) { return path.join(runtimeDir(profile), 'stream-heartbeats'); }

function ensureDir(profile) {
  fs.mkdirSync(runtimeDir(profile), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(runtimeDir(profile), 0o700); } catch (_) { /* best effort */ }
}

export function heartbeatAgeMs(profile) {
  try {
    const st = fs.statSync(heartbeatPath(profile));
    // A newly created file's mtimeMs keeps sub-ms precision while Date.now()
    // is truncated, so the raw difference can be slightly negative.
    return Math.max(0, Date.now() - st.mtimeMs);
  } catch (_) { return null; }
}

export function singletonAlive(profile) {
  const age = heartbeatAgeMs(profile);
  return age !== null && age < HEARTBEAT_TTL_MS;
}

export function singletonPid(profile) {
  try {
    const raw = fs.readFileSync(pidFilePath(profile), 'utf8');
    const pid = parseInt(raw.trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch (_) { return null; }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHeartbeat(ttlMs, profile) {
  const deadline = Date.now() + ttlMs;
  while (Date.now() < deadline) {
    if (singletonAlive(profile)) return true;
    await sleep(HEARTBEAT_POLL_MS);
  }
  return singletonAlive(profile);
}

// Looper kills every process whose environment has LOOPER_RUN=<id> when that
// run stops, so the shared listener must not keep the starting run's LOOPER_*.
export function listenerEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith('LOOPER_')) delete env[key];
  }
  return env;
}

// Best-effort detached spawn. logFd is opened append-mode so the daemon's
// stderr/stdout land in listener.log. The spawning process must close its
// own copy after spawn returns — child inherits its own fd.
function spawnDetached({ singletonPath, env, profile }) {
  ensureDir(profile);
  const logFd = fs.openSync(listenerLogPath(profile), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [singletonPath], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: listenerEnv({ ...env, SLACK_PROFILE: profile ?? envProfile() }),
    });
    child.unref();
    return child.pid;
  } finally {
    try { fs.closeSync(logFd); } catch (_) { /* best effort */ }
  }
}

// Acquire a short-lived O_EXCL lock on spawn.lock. Returns the fd on
// success or null on contention. Callers MUST close + unlink in a finally.
function tryAcquireSpawnLock(profile) {
  try {
    return fs.openSync(
      spawnLockPath(profile),
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600,
    );
  } catch (err) {
    if (err.code === 'EEXIST') return null;
    throw err;
  }
}

function releaseSpawnLock(fd, profile) {
  if (fd !== null && fd !== undefined) {
    try { fs.closeSync(fd); } catch (_) { /* best effort */ }
  }
  try { fs.unlinkSync(spawnLockPath(profile)); } catch (_) { /* best effort */ }
}

// Ensures a singleton slack-listen daemon is running. Returns:
//   { alreadyRunning: true,  pid, heartbeat_age_ms }
//   { spawned:        true,  pid, heartbeat_age_ms, warning? }
//   { error: '<code>', ... } on hard failure (caller decides whether to surface)
//
// Options:
//   singletonPath: override the default listener path (tests only).
//   env: extra env vars to pass to the spawned child (e.g. SLACK_USER_TOKEN
//        when caller has them; otherwise child inherits via process.env).
//   profile: whose listener (default: SLACK_PROFILE, else "default").
export async function ensureRunning({ singletonPath = SINGLETON_LISTENER_PATH, env = {}, profile } = {}) {
  ensureDir(profile);

  if (singletonAlive(profile)) {
    return { alreadyRunning: true, pid: singletonPid(profile), heartbeat_age_ms: heartbeatAgeMs(profile) };
  }

  let lockFd = tryAcquireSpawnLock(profile);
  if (lockFd === null) {
    // Concurrent spawn in flight — wait for the winner's heartbeat.
    if (await waitForHeartbeat(SPAWN_LOCK_TIMEOUT_MS, profile)) {
      return {
        alreadyRunning: true, pid: singletonPid(profile),
        heartbeat_age_ms: heartbeatAgeMs(profile), spawnedByPeer: true,
      };
    }
    // Spawn lock is stuck (peer crashed before posting heartbeat). Reclaim.
    try { fs.unlinkSync(spawnLockPath(profile)); } catch (_) { /* best effort */ }
    lockFd = tryAcquireSpawnLock(profile);
    if (lockFd === null) {
      return { error: 'spawn_lock_contention' };
    }
  }

  try {
    fs.writeSync(lockFd, `${process.pid}\n${Date.now()}\n`);
    // Last-chance recheck — singleton may have come up between our liveness
    // check and lock acquisition.
    if (singletonAlive(profile)) {
      return {
        alreadyRunning: true, pid: singletonPid(profile),
        heartbeat_age_ms: heartbeatAgeMs(profile),
      };
    }
    const childPid = spawnDetached({ singletonPath, env, profile });
    const ok = await waitForHeartbeat(FIRST_HEARTBEAT_WAIT_MS, profile);
    return {
      spawned: true,
      pid: singletonPid(profile) ?? childPid,
      heartbeat_age_ms: heartbeatAgeMs(profile),
      ...(ok ? {} : { warning: 'no_heartbeat_within_first_attempt' }),
    };
  } finally {
    releaseSpawnLock(lockFd, profile);
  }
}

// === Daemon-side API (called by the singleton process itself) ===

export function writeHeartbeat() {
  ensureDir();
  const now = new Date();
  const target = heartbeatPath();
  try {
    fs.utimesSync(target, now, now);
  } catch (err) {
    if (err.code === 'ENOENT') {
      fs.writeFileSync(target, '', { mode: 0o600 });
    } else { throw err; }
  }
}

export function writePidFile(pid = process.pid) {
  ensureDir();
  fs.writeFileSync(pidFilePath(), String(pid) + '\n', { mode: 0o600 });
}

export function clearSingletonFiles() {
  for (const p of [heartbeatPath(), pidFilePath()]) {
    try { fs.unlinkSync(p); } catch (_) { /* best effort */ }
  }
}
