// Tests for src/cli.mjs: argument parsing and coercion against the tools'
// JSON Schemas, and the CLI run through src/server.mjs without credentials.

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { coerce, matches, parseArgv, runCli } from '../src/cli.mjs';

const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.mjs');

describe('parseArgv', () => {
  it('reads --k v, --k=v, flags, --no- flags and repeated keys', () => {
    assert.deepEqual(parseArgv(['--a', '1', '--b=x', '--c', '--no-d', '--e', 'p', '--e', 'q']), {
      a: ['1'], b: ['x'], c: true, d: false, e: ['p', 'q'],
    });
  });

  it('rejects a bare argument', () => {
    assert.throws(() => parseArgv(['oops']), /Unexpected positional argument/);
  });
});

describe('coerce', () => {
  const target = { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }] };

  it('keeps an ID-like value a string', () => {
    assert.equal(coerce({ type: 'string' }, ['1794248982.212609']), '1794248982.212609');
  });

  it('a single target stays a string, a repeated one becomes an array', () => {
    assert.equal(coerce(target, ['#general']), '#general');
    assert.deepEqual(coerce(target, ['@pat', '@sam']), ['@pat', '@sam']);
  });

  it('turns numbers and booleans into their types', () => {
    assert.equal(coerce({ type: 'number' }, ['5']), 5);
    assert.equal(coerce({ type: 'boolean' }, true), true);
    assert.equal(coerce({ type: 'boolean' }, ['false']), false);
  });

  it('parses JSON for object arrays', () => {
    const buttons = { type: 'array', items: { type: 'object' } };
    assert.deepEqual(coerce(buttons, ['[{"id":"ok","label":"OK"}]']), [{ id: 'ok', label: 'OK' }]);
    assert.deepEqual(coerce(buttons, ['{"id":"a","label":"A"}', '{"id":"b","label":"B"}']), [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]);
  });

  it('matches checks enums', () => {
    assert.equal(matches({ type: 'string', enum: ['a', 'b'] }, 'c'), false);
  });
});

describe('runCli', () => {
  const tool = {
    name: 'echo',
    description: 'Echo the arguments. More text.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, n: { type: 'number' } }, required: ['text'] },
  };
  const capture = async (argv) => {
    const out = [];
    const [log, err] = [console.log, console.error];
    console.log = (s) => out.push(String(s));
    console.error = (s) => out.push(String(s));
    try {
      const code = await runCli(argv, { tools: [tool], call: async (name, args) => ({ content: [{ type: 'text', text: JSON.stringify({ name, args }) }] }) });
      return { code, out: out.join('\n') };
    } finally {
      console.log = log;
      console.error = err;
    }
  };

  it('calls the tool with typed arguments', async () => {
    const r = await capture(['echo', '--text', 'hi', '--n', '3']);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), { name: 'echo', args: { text: 'hi', n: 3 } });
  });

  it('refuses a missing required parameter, an unknown one and a wrong type', async () => {
    assert.match((await capture(['echo'])).out, /--text: required/);
    assert.match((await capture(['echo', '--text', 'a', '--x', '1'])).out, /Unknown parameter "--x"/);
    assert.match((await capture(['echo', '--text', 'a', '--n', 'abc'])).out, /--n: expected number/);
  });

  it('lists tools and shows help', async () => {
    assert.match((await capture(['tools'])).out, /^echo\s+Echo the arguments$/);
    assert.match((await capture(['help', 'echo'])).out, /--text <string>\s+required/);
  });
});

describe('CLI through server.mjs', () => {
  let root;
  let dir;
  const cli = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [ENTRY, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: root, SLACK_CONFIG_DIR: dir, XDG_RUNTIME_DIR: root, ...extra },
      encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-cli-'));
    dir = path.join(root, 'cfg');
    fs.mkdirSync(dir);
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it('tools and help work without credentials', () => {
    const tools = cli(['tools']);
    assert.equal(tools.code, 0);
    assert.match(tools.out, /^whoami\s/m);
    assert.match(tools.out, /^slack_send\s/m);
    assert.match(cli(['help', 'slack_send']).out, /--target <string\|string\[\] \(repeat the flag\)>\s+required/);
  });

  it('a call without credentials prints the setup steps and exits 1', () => {
    const r = cli(['whoami']);
    assert.equal(r.code, 1);
    assert.match(r.out, /Slack isn't set up/);
    assert.ok(r.out.includes(path.join(dir, 'user-token')));
  });

  it('with several profiles, --account is required and listed in help', () => {
    fs.writeFileSync(path.join(dir, 'user-token'), 'xoxb-not-a-user-token');
    fs.writeFileSync(path.join(dir, 'user-token-work'), 'xoxb-not-a-user-token');
    try {
      const missing = cli(['whoami']);
      assert.equal(missing.code, 1);
      assert.match(missing.out, /--account: required/);
      assert.match(cli(['help', 'whoami']).out, /--account <default\|work>/);
      const r = cli(['whoami', '--account', 'work']);
      assert.equal(r.code, 1);
      assert.ok(r.out.startsWith('Account: work\n'));
      assert.match(r.out, /does not start with "xoxp-"/);
      assert.ok(r.out.includes(path.join(dir, 'user-token-work')));
      const pinned = cli(['whoami'], { SLACK_PROFILE: 'work' });
      assert.ok(!pinned.out.includes('Account:'));
      assert.ok(pinned.out.includes(path.join(dir, 'user-token-work')));
    } finally {
      fs.rmSync(path.join(dir, 'user-token'));
      fs.rmSync(path.join(dir, 'user-token-work'));
    }
  });
});
