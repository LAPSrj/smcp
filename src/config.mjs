// Slack tokens, one set per profile. Each token resolves from its env var,
// then the file its *_FILE env var names, then the profile's file in the
// config folder (~/.config/slack-mcp/, or SLACK_CONFIG_DIR). The profile
// `default` uses the files without a suffix (user-token); a named profile
// adds its name (user-token-work).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PROFILE = 'default';
export const PROFILE_RE = /^[a-zA-Z0-9_-]+$/;
const USER_TOKEN_FILE_RE = /^user-token(?:-([a-zA-Z0-9_-]+))?$/;

export class SetupError extends Error {}

export const TOKEN_FILES = {
  SLACK_USER_TOKEN: { fileVar: 'SLACK_USER_TOKEN_FILE', name: 'user-token' },
  SLACK_APP_TOKEN: { fileVar: 'SLACK_APP_TOKEN_FILE', name: 'app-token' },
  SLACK_BOT_TOKEN: { fileVar: 'SLACK_BOT_TOKEN_FILE', name: 'bot-token' },
};

export function configDir(env = process.env) {
  return env.SLACK_CONFIG_DIR || path.join(os.homedir(), '.config', 'slack-mcp');
}

export function envProfile(env = process.env) {
  return env.SLACK_PROFILE?.trim() || DEFAULT_PROFILE;
}

export function checkProfile(profile) {
  if (typeof profile !== 'string' || !PROFILE_RE.test(profile)) {
    throw new SetupError(
      `The Slack profile ${JSON.stringify(profile)} isn't a valid name. SLACK_PROFILE must match ${PROFILE_RE}, because it's a file name suffix.`,
    );
  }
  return profile;
}

export function tokenFilePath(key, { env = process.env, configDir: dir = configDir(env), profile = envProfile(env) } = {}) {
  const { fileVar, name } = TOKEN_FILES[key];
  return env[fileVar] || path.join(dir, profile === DEFAULT_PROFILE ? name : `${name}-${profile}`);
}

// Profiles that have a user token file, `default` first, then by name.
export function listProfiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const names = entries.flatMap((f) => {
    const m = USER_TOKEN_FILE_RE.exec(f);
    // The profile `default` reads user-token, so user-token-default isn't one.
    if (!m || m[1] === DEFAULT_PROFILE) return [];
    return [m[1] ?? DEFAULT_PROFILE];
  });
  return [...new Set(names)].sort((a, b) =>
    a === DEFAULT_PROFILE ? -1 : b === DEFAULT_PROFILE ? 1 : a.localeCompare(b),
  );
}

export const CREDENTIAL_VARS = Object.entries(TOKEN_FILES).flatMap(([key, { fileVar }]) => [key, fileVar]);

// The env block picks the account when it sets SLACK_PROFILE or any
// credential, because an env credential would otherwise apply to every
// profile. Otherwise the agent picks one per call, but only when several
// profiles exist.
export function accountMode(env = process.env, dir = configDir(env)) {
  const pinned = env.SLACK_PROFILE?.trim();
  if (pinned) return { kind: 'single', profile: pinned, pinned: true };
  if (CREDENTIAL_VARS.some((v) => env[v])) return { kind: 'single', profile: DEFAULT_PROFILE, pinned: true };
  const profiles = listProfiles(dir);
  if (profiles.length < 2) return { kind: 'single', profile: profiles[0] ?? DEFAULT_PROFILE, pinned: false };
  return { kind: 'multi', profiles };
}

export function sameMode(a, b) {
  if (a.kind === 'single' && b.kind === 'single') return a.profile === b.profile;
  if (a.kind === 'multi' && b.kind === 'multi') return a.profiles.join('\n') === b.profiles.join('\n');
  return false;
}

function readOptional(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
}

// An empty env value (e.g. an unresolved "${VAR}" in an MCP config) or an
// empty file counts as unset. sources says where each token came from: 'env',
// or the path of the file read.
export function resolveTokens({ env = process.env, configDir: dir = configDir(env), profile = envProfile(env) } = {}) {
  checkProfile(profile);
  const tokens = {};
  const sources = {};
  for (const key of Object.keys(TOKEN_FILES)) {
    if (env[key]) {
      tokens[key] = env[key];
      sources[key] = 'env';
      continue;
    }
    const file = tokenFilePath(key, { env, configDir: dir, profile });
    const value = readOptional(file)?.trim();
    if (value) {
      tokens[key] = value;
      sources[key] = file;
    }
  }
  return { tokens, sources };
}

// Fills env with the profile's tokens, for the listener, which reads env.
export function loadConfig({ env = process.env, configDir: dir = configDir(env), profile = envProfile(env) } = {}) {
  const { tokens, sources } = resolveTokens({ env, configDir: dir, profile });
  Object.assign(env, tokens);
  return sources;
}

export function missingTokenHelp(key, { env = process.env, configDir: dir = configDir(env), profile = envProfile(env) } = {}) {
  return `set ${key} in the MCP server env, or write it to ${tokenFilePath(key, { env, configDir: dir, profile })} (mode 0600).`;
}

export function setupMessage(profile, { env = process.env, configDir: dir = configDir(env) } = {}) {
  const file = (key) => tokenFilePath(key, { env, configDir: dir, profile });
  const userFile = file('SLACK_USER_TOKEN');
  const forProfile = profile === DEFAULT_PROFILE ? '' : ` for the profile "${profile}"`;
  return [
    `Slack isn't set up${forProfile}: no user token (xoxp-…) found.`,
    "Ask the user to run this in their own terminal, and don't ask for the token in the chat:",
    '',
    `  mkdir -p -m 700 ${path.dirname(userFile)}`,
    `  install -m 600 /dev/stdin ${userFile}   # paste the xoxp-… token, press Enter, then Ctrl-D`,
    '',
    "The token is the User OAuth Token on the Slack app's OAuth & Permissions page (the README's Setup section creates the app).",
    `The optional bot token (xoxb-…) goes in ${file('SLACK_BOT_TOKEN')}, and the app token (xapp-…) the listener needs goes in ${file('SLACK_APP_TOKEN')}, the same way.`,
    'The files are read on every call, so no restart is needed. Setting SLACK_USER_TOKEN in the server\'s env block works too, after a restart.',
  ].join('\n');
}
