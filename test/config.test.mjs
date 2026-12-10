// Tests for src/config.mjs: profiles and token lookup from env, *_FILE and
// the config folder. Every test passes its own env object and folder, so
// nothing reads the real home config.

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  SetupError, accountMode, listProfiles, loadConfig, missingTokenHelp, resolveTokens, setupMessage, tokenFilePath,
} from '../src/config.mjs';

let SANDBOX;
let configDir;

function put(name, content = 'x') {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, name), content);
}

beforeEach(() => {
  SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-mcp-config-'));
  configDir = path.join(SANDBOX, 'home', '.config', 'slack-mcp');
});

afterEach(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('resolveTokens', () => {
  it('finds nothing when no files exist', () => {
    assert.deepEqual(resolveTokens({ env: {}, configDir }), { tokens: {}, sources: {} });
  });

  it('the env var wins over its _FILE and the profile file', () => {
    const custom = path.join(SANDBOX, 'elsewhere');
    fs.writeFileSync(custom, 'xoxp-custom\n');
    put('user-token', 'xoxp-file\n');
    const env = { SLACK_USER_TOKEN: 'xoxp-env', SLACK_USER_TOKEN_FILE: custom };
    const { tokens, sources } = resolveTokens({ env, configDir });
    assert.equal(tokens.SLACK_USER_TOKEN, 'xoxp-env');
    assert.equal(sources.SLACK_USER_TOKEN, 'env');
  });

  it('*_FILE wins over the profile file', () => {
    const custom = path.join(SANDBOX, 'elsewhere');
    fs.writeFileSync(custom, 'xoxp-custom\n');
    put('user-token', 'xoxp-default\n');
    const env = { SLACK_USER_TOKEN_FILE: custom };
    assert.equal(resolveTokens({ env, configDir }).tokens.SLACK_USER_TOKEN, 'xoxp-custom');
    assert.equal(tokenFilePath('SLACK_USER_TOKEN', { env, configDir }), custom);
  });

  it('reads trimmed tokens from the config folder, bot token included', () => {
    put('user-token', '  xoxp-file\n');
    put('app-token', 'xapp-file\n');
    put('bot-token', 'xoxb-file\n');
    const { tokens, sources } = resolveTokens({ env: {}, configDir });
    assert.deepEqual(tokens, { SLACK_USER_TOKEN: 'xoxp-file', SLACK_APP_TOKEN: 'xapp-file', SLACK_BOT_TOKEN: 'xoxb-file' });
    assert.equal(sources.SLACK_APP_TOKEN, path.join(configDir, 'app-token'));
  });

  it("a named profile reads its own files, and default reads the files without a suffix", () => {
    put('user-token', 'xoxp-default');
    put('user-token-work', 'xoxp-work');
    put('bot-token-work', 'xoxb-work');
    assert.equal(resolveTokens({ env: {}, configDir, profile: 'work' }).tokens.SLACK_USER_TOKEN, 'xoxp-work');
    assert.equal(resolveTokens({ env: {}, configDir, profile: 'work' }).tokens.SLACK_BOT_TOKEN, 'xoxb-work');
    assert.equal(resolveTokens({ env: {}, configDir, profile: 'default' }).tokens.SLACK_USER_TOKEN, 'xoxp-default');
    assert.equal(resolveTokens({ env: {}, configDir, profile: 'default' }).tokens.SLACK_BOT_TOKEN, undefined);
  });

  it('SLACK_PROFILE picks the profile when none is passed', () => {
    put('user-token-work', 'xoxp-work');
    assert.equal(resolveTokens({ env: { SLACK_PROFILE: 'work' }, configDir }).tokens.SLACK_USER_TOKEN, 'xoxp-work');
  });

  it('SLACK_CONFIG_DIR moves the config folder', () => {
    put('user-token', 'xoxp-moved');
    assert.equal(resolveTokens({ env: { SLACK_CONFIG_DIR: configDir } }).tokens.SLACK_USER_TOKEN, 'xoxp-moved');
  });

  it('an empty token in env or an empty file counts as unset', () => {
    put('user-token', 'xoxp-file\n');
    assert.equal(resolveTokens({ env: { SLACK_USER_TOKEN: '' }, configDir }).tokens.SLACK_USER_TOKEN, 'xoxp-file');
    put('user-token', '\n');
    assert.deepEqual(resolveTokens({ env: {}, configDir }).tokens, {});
  });

  it('an invalid profile name is a setup error, not a path', () => {
    assert.throws(() => resolveTokens({ env: {}, configDir, profile: '../x' }), SetupError);
  });

  it('throws when a token path cannot be read', () => {
    fs.mkdirSync(path.join(configDir, 'user-token'), { recursive: true });
    assert.throws(() => resolveTokens({ env: {}, configDir }), { code: 'EISDIR' });
  });
});

describe('loadConfig', () => {
  it('fills env from the profile files for the listener', () => {
    put('user-token-work', 'xoxp-work');
    put('app-token-work', 'xapp-work');
    const env = { SLACK_PROFILE: 'work' };
    loadConfig({ env, configDir });
    assert.equal(env.SLACK_USER_TOKEN, 'xoxp-work');
    assert.equal(env.SLACK_APP_TOKEN, 'xapp-work');
  });

  it('no longer reads a .env file', () => {
    put('.env', 'SLACK_USER_TOKEN=xoxp-dotenv\n');
    const env = {};
    loadConfig({ env, configDir });
    assert.equal(env.SLACK_USER_TOKEN, undefined);
  });
});

describe('listProfiles', () => {
  it('a user token file is a profile, default first, and other files are ignored', () => {
    for (const f of ['user-token-work', 'user-token', 'user-token-acme', 'bot-token-solo', 'app-token-solo', 'user-token-bad.name', 'user-token.bak']) put(f);
    assert.deepEqual(listProfiles(configDir), ['default', 'acme', 'work']);
  });

  it("user-token-default isn't a profile, because the default profile reads user-token", () => {
    put('user-token-default');
    assert.deepEqual(listProfiles(configDir), []);
    put('user-token-work');
    assert.deepEqual(listProfiles(configDir), ['work']);
  });

  it('a missing folder has no profiles', () => {
    assert.deepEqual(listProfiles(path.join(SANDBOX, 'nope')), []);
  });
});

describe('accountMode', () => {
  it('no profiles or one profile is single-account', () => {
    assert.deepEqual(accountMode({}, configDir), { kind: 'single', profile: 'default', pinned: false });
    put('user-token-work');
    assert.deepEqual(accountMode({}, configDir), { kind: 'single', profile: 'work', pinned: false });
  });

  it('several profiles make the agent pick', () => {
    put('user-token');
    put('user-token-work');
    assert.deepEqual(accountMode({}, configDir), { kind: 'multi', profiles: ['default', 'work'] });
  });

  it('SLACK_PROFILE pins the account', () => {
    put('user-token');
    put('user-token-work');
    assert.deepEqual(accountMode({ SLACK_PROFILE: 'work' }, configDir), { kind: 'single', profile: 'work', pinned: true });
  });

  it('any token variable or its _FILE in the env block pins the default profile, so it never applies to every profile', () => {
    put('user-token');
    put('user-token-work');
    for (const v of ['SLACK_USER_TOKEN', 'SLACK_USER_TOKEN_FILE', 'SLACK_BOT_TOKEN', 'SLACK_BOT_TOKEN_FILE', 'SLACK_APP_TOKEN', 'SLACK_APP_TOKEN_FILE']) {
      assert.deepEqual(accountMode({ [v]: 'x' }, configDir), { kind: 'single', profile: 'default', pinned: true }, v);
    }
  });
});

describe('messages', () => {
  it('missingTokenHelp names the env var and the profile file, not a .env', () => {
    const msg = missingTokenHelp('SLACK_APP_TOKEN', { env: {}, configDir, profile: 'work' });
    assert.match(msg, /SLACK_APP_TOKEN in the MCP server env/);
    assert.ok(msg.includes(path.join(configDir, 'app-token-work')));
    assert.ok(!msg.includes('.env'));
  });

  it("the default profile's setup message gives the install command and doesn't mention profiles", () => {
    const msg = setupMessage('default', { env: {}, configDir });
    assert.ok(msg.startsWith("Slack isn't set up: no user token"));
    assert.ok(msg.includes(`install -m 600 /dev/stdin ${path.join(configDir, 'user-token')}`));
  });

  it("a named profile's setup message names it and its files", () => {
    const msg = setupMessage('work', { env: {}, configDir });
    assert.ok(msg.includes('for the profile "work"'));
    assert.ok(msg.includes(path.join(configDir, 'user-token-work')));
    assert.ok(msg.includes(path.join(configDir, 'app-token-work')));
  });
});
