// Tests for src/server.mjs over stdio: starting without credentials, the
// account parameter, and the config folder watch. Each test has its own
// config folder and runtime folder, and the tokens are never valid, so no
// test reaches Slack.

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.mjs');
let root;
let dir;
let client;

// A user token without the xoxp- prefix fails before any Slack call.
const put = (name, value = 'xoxb-not-a-user-token') => fs.writeFileSync(path.join(dir, name), value);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(extra = {}) {
  const changes = [];
  client = new Client({ name: 'test', version: '1.0.0' });
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changes.push(Date.now()); });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: { PATH: process.env.PATH ?? '', HOME: root, SLACK_CONFIG_DIR: dir, XDG_RUNTIME_DIR: root, ...extra },
    stderr: 'ignore',
  }));
  return { client, changes };
}

async function accountEnum(c, tool = 'whoami') {
  const { tools } = await c.listTools();
  return tools.find((t) => t.name === tool).inputSchema.properties?.account?.enum;
}

async function until(check, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error('timed out');
}

const text = (r) => r.content.map((c) => c.text).join('\n');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-server-'));
  dir = path.join(root, 'cfg');
  fs.mkdirSync(dir);
});

afterEach(async () => {
  await client?.close();
  client = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('MCP server', () => {
  it('starts without credentials and answers each call with the setup steps', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    assert.equal(tools.length, 13);
    assert.ok(tools.some((t) => t.name === 'whoami'));
    assert.equal(client.getServerVersion().name, 'slack');
    for (const name of ['whoami', 'slack_history']) {
      const r = await client.callTool({ name, arguments: { target: '#general' } });
      assert.equal(r.isError, true);
      assert.match(text(r), /Slack isn't set up/);
      assert.ok(text(r).includes(`install -m 600 /dev/stdin ${path.join(dir, 'user-token')}`));
    }
  });

  it('one profile: no account parameter', async () => {
    put('user-token-work');
    const { client } = await connect();
    assert.equal(await accountEnum(client), undefined);
  });

  it('several profiles: a required account enum, and results name the account', async () => {
    put('user-token');
    put('user-token-work');
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const t of tools) {
      assert.deepEqual(t.inputSchema.properties.account.enum, ['default', 'work']);
      assert.ok(t.inputSchema.required.includes('account'));
    }
    const missing = await client.callTool({ name: 'whoami', arguments: {} });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /Pass account, one of: default, work/);
    const r = await client.callTool({ name: 'whoami', arguments: { account: 'work' } });
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, 'Account: work');
    assert.ok(text(r).includes(path.join(dir, 'user-token-work')));
  });

  it('adding and removing a profile sends list_changed and updates the enum', async () => {
    put('user-token');
    const { client, changes } = await connect();
    put('user-token-work');
    await until(() => changes.length > 0);
    assert.deepEqual(await accountEnum(client), ['default', 'work']);
    put('user-token-acme');
    await until(async () => (await accountEnum(client))?.length === 3);
    assert.deepEqual(await accountEnum(client, 'slack_send'), ['default', 'acme', 'work']);
    fs.rmSync(path.join(dir, 'user-token-work'));
    fs.rmSync(path.join(dir, 'user-token-acme'));
    await until(async () => (await accountEnum(client)) === undefined);
  });

  it('a config folder created after startup is watched', async () => {
    fs.rmdirSync(dir);
    const { client, changes } = await connect();
    fs.mkdirSync(dir);
    put('user-token');
    put('user-token-work');
    await until(() => changes.length > 0);
    await until(async () => (await accountEnum(client))?.length === 2);
  });

  it('the config folder deleted and created again is still watched', async () => {
    put('user-token');
    const { client } = await connect();
    fs.rmSync(dir, { recursive: true });
    await sleep(400);
    fs.mkdirSync(dir);
    await sleep(300);
    put('user-token');
    put('user-token-work');
    await until(async () => (await accountEnum(client))?.length === 2);
  });

  it('SLACK_PROFILE pins the account even with several profiles', async () => {
    put('user-token');
    put('user-token-work');
    const { client } = await connect({ SLACK_PROFILE: 'work' });
    assert.equal(await accountEnum(client), undefined);
    const r = await client.callTool({ name: 'whoami', arguments: {} });
    assert.ok(text(r).includes(path.join(dir, 'user-token-work')));
    assert.ok(!text(r).includes('Account:'));
  });

  it('a token file in the env block pins the default profile, so it never mixes with another profile', async () => {
    put('user-token');
    put('user-token-work');
    const { client } = await connect({ SLACK_BOT_TOKEN_FILE: path.join(dir, 'other') });
    assert.equal(await accountEnum(client), undefined);
  });

  it("user-token-default doesn't add a profile", async () => {
    put('user-token');
    put('user-token-default');
    const { client } = await connect();
    assert.equal(await accountEnum(client), undefined);
  });
});
