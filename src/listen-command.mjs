// Builds the Monitor() spec for the per-agent stream binary.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_PROFILE } from './config.mjs';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STREAM_BINARY_PATH = path.join(PACKAGE_ROOT, 'scripts', 'slack-listen-stream.mjs');

// Monitor starts the command with a stripped env, so a named profile goes on
// the command line. The default profile's command has no --profile.
export function buildMonitor({ watch_self, include_subtypes, channel, thread, profile } = {}) {
  const cliArgs = [];
  if (profile && profile !== DEFAULT_PROFILE) cliArgs.push('--profile', profile);
  if (watch_self) cliArgs.push('--watch-self');
  if (include_subtypes) cliArgs.push('--include-subtypes');
  if (channel) cliArgs.push('--channel', channel);
  if (thread) cliArgs.push('--thread', thread);
  return {
    command: `node ${STREAM_BINARY_PATH}${cliArgs.length ? ' ' + cliArgs.join(' ') : ''}`,
    description: 'Slack',
    persistent: true,
    timeout_ms: 3600000,
  };
}

// Filters on channel only: --thread would drop top-level replies, and replies
// in DMs are usually top-level.
export function replyWatch(channelId, profile) {
  return {
    hint:
      `If you expect a reply to this message, start this Monitor now, unless a Monitor you already run covers channel ${channelId}. ` +
      'It delivers both top-level messages and thread replies in this conversation, so in a busy channel it also delivers unrelated messages.',
    monitor: buildMonitor({ channel: channelId, profile }),
  };
}
