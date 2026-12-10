// Per-user runtime dir shared by every slack-mcp process:
// $XDG_RUNTIME_DIR/slack-mcp/, or $TMPDIR/slack-mcp-<uid>/. A named profile
// gets its own listener, so its files are in profiles/<name>/ under it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_PROFILE, PROFILE_RE, envProfile } from './config.mjs';

// XDG_RUNTIME_DIR can name a dir that was never created (WSL without a
// systemd user session), and mkdir under root-owned /run/user fails.
function usableXdgDir(xdg) {
  if (!xdg || !path.isAbsolute(xdg)) return false;
  try {
    if (!fs.statSync(xdg).isDirectory()) return false;
    fs.accessSync(xdg, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch (_) { return false; }
}

export function runtimeDir(profile = envProfile()) {
  if (!PROFILE_RE.test(profile)) throw new Error(`invalid Slack profile name: ${JSON.stringify(profile)}`);
  const xdg = process.env.XDG_RUNTIME_DIR;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'nouid';
  const base = usableXdgDir(xdg) ? path.join(xdg, 'slack-mcp') : path.join(os.tmpdir(), `slack-mcp-${uid}`);
  return profile === DEFAULT_PROFILE ? base : path.join(base, 'profiles', profile);
}
