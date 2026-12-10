// CLI mode: the same tools the MCP server exposes, callable from a shell.
//
//   slack-mcp whoami
//   slack-mcp slack_history --target "#general" --limit 5
//   slack-mcp tools            # every tool, one per line
//   slack-mcp help slack_send  # that tool's parameters
//
// Tools are handed in from server.mjs (the registry both modes read), so a
// tool added for MCP is a CLI subcommand for free.

// `--key value`, `--key=value`, `--flag` (true), `--no-flag` (false). A key
// repeated becomes an array, so `--x a --x b` fills an array param.
export function parseArgv(argv) {
  const out = {};
  const push = (key, value) => {
    const prev = out[key];
    if (Array.isArray(prev)) prev.push(value);
    else out[key] = [value];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument "${arg}". Parameters are passed as --name value.`);
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      push(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      if (body.startsWith('no-')) out[body.slice(3)] = false;
      else out[body] = true;
      continue;
    }
    push(body, next);
    i++;
  }
  return out;
}

// Whether value fits a tool's JSON Schema, for the parts the tools use.
export function matches(schema, value) {
  if (!schema) return true;
  if (schema.oneOf) return schema.oneOf.some((s) => matches(s, value));
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value)
        && (schema.minItems === undefined || value.length >= schema.minItems)
        && (!schema.items || value.every((v) => matches(schema.items, v)));
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    default: return true;
  }
}

function parseJson(s) {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch {
    return { ok: false };
  }
}

// argv is all strings and the tool schemas are not. Offer the schema the
// plausible readings of the string and keep the first it accepts, so the
// field's own schema decides. Strings come first, so an ID stays a string.
export function coerce(schema, raw) {
  const candidates = [];

  if (typeof raw === 'boolean') {
    candidates.push(raw, String(raw));
  } else if (raw.length > 1) {
    candidates.push(raw);
    const nums = raw.map(Number);
    if (nums.every((n) => !Number.isNaN(n))) candidates.push(nums);
    const parsed = raw.map(parseJson);
    if (parsed.every((p) => p.ok)) candidates.push(parsed.map((p) => p.value));
  } else {
    const one = raw[0];
    candidates.push(one, [one]);
    const n = Number(one);
    if (one.trim() !== '' && !Number.isNaN(n)) candidates.push(n, [n]);
    if (one === 'true') candidates.push(true);
    if (one === 'false') candidates.push(false);
    if (/^\s*[[{]/.test(one)) {
      const p = parseJson(one);
      if (p.ok) candidates.push(p.value, [p.value]);
    }
  }

  for (const c of candidates) {
    if (matches(schema, c)) return c;
  }
  return typeof raw === 'boolean' ? raw : raw.length > 1 ? raw : raw[0];
}

// Best-effort one-word type for help.
function typeName(schema = {}) {
  if (schema.enum) return schema.enum.join('|');
  if (schema.oneOf) return schema.oneOf.map(typeName).join('|');
  if (schema.type === 'array') {
    return schema.items?.type === 'object' ? 'JSON object[] (repeat the flag, or one JSON array)' : `${typeName(schema.items)}[] (repeat the flag)`;
  }
  if (schema.type === 'object') return 'JSON object';
  return schema.type ?? 'value';
}

function toolHelp(tool) {
  const lines = [tool.name, '', `  ${tool.description}`, ''];
  const props = Object.entries(tool.inputSchema.properties ?? {});
  const required = new Set(tool.inputSchema.required ?? []);
  if (!props.length) {
    lines.push('  (no parameters)');
  } else {
    lines.push('Parameters:');
    const ordered = [...props.filter(([n]) => required.has(n)), ...props.filter(([n]) => !required.has(n))];
    for (const [name, schema] of ordered) {
      const flag = `  --${name} <${typeName(schema)}>`;
      const tags = [required.has(name) ? 'required' : 'optional', schema.description].filter(Boolean).join(' — ');
      lines.push(flag.length < 46 ? `${flag.padEnd(46)} ${tags}` : `${flag}\n${' '.repeat(47)}${tags}`);
    }
  }
  return lines.join('\n');
}

function usage(tools) {
  return [
    'slack-mcp: send and read Slack messages as you (or your bot), as an MCP server and as a CLI.',
    '',
    'Usage:',
    '  slack-mcp                          run as an MCP server on stdio (no args)',
    '  slack-mcp <tool> [--param value]   call one tool and print the result',
    `  slack-mcp tools [filter]           list the ${tools.size} tools (optionally filtered)`,
    "  slack-mcp help <tool>              show a tool's parameters",
    '',
    'Examples:',
    '  slack-mcp whoami',
    '  slack-mcp slack_history --target "#general" --limit 5',
    '  slack-mcp slack_search --query "deploy after:2026-11-01" --limit 10',
    '  slack-mcp slack_send --target @me --text "Build finished" --file_paths /tmp/report.pdf',
    '  slack-mcp slack_send --target @pat --target @sam --text "Group DM"',
    '',
    'Credentials: set SLACK_USER_TOKEN, or save the user token to ~/.config/slack-mcp/user-token, same as the server.',
    'With several profiles (user-token-<name>), every tool takes --account <name>, unless SLACK_PROFILE=<name> picks one.',
  ].join('\n');
}

// Run one CLI invocation. tools: the tool list; call(name, args) runs one.
// Returns the process exit code.
export async function runCli(argv, { tools: list, call }) {
  const tools = new Map(list.map((t) => [t.name, t]));
  const [command, ...rest] = argv;

  if (!command || command === '--help' || command === '-h' || command === 'help') {
    const target = command === 'help' ? rest[0] : undefined;
    if (target) {
      const tool = tools.get(target);
      if (!tool) {
        console.error(`Unknown tool "${target}". Run \`slack-mcp tools\` to list them.`);
        return 1;
      }
      console.log(toolHelp(tool));
      return 0;
    }
    console.log(usage(tools));
    return 0;
  }

  if (command === 'tools' || command === 'list') {
    const filter = rest[0]?.toLowerCase();
    const width = Math.max(...[...tools.keys()].map((n) => n.length)) + 2;
    let shown = 0;
    for (const tool of tools.values()) {
      if (filter && !`${tool.name} ${tool.description}`.toLowerCase().includes(filter)) continue;
      console.log(`${tool.name.padEnd(width)}${tool.description.split('. ')[0]}`);
      shown++;
    }
    if (!shown) console.error(`No tools match "${rest[0]}".`);
    return shown ? 0 : 1;
  }

  const tool = tools.get(command);
  if (!tool) {
    console.error(`Unknown tool "${command}". Run \`slack-mcp tools\` to list them.`);
    return 1;
  }

  let raw;
  try {
    raw = parseArgv(rest);
  } catch (e) {
    console.error(e.message);
    return 1;
  }

  if (raw.help === true || raw.h === true) {
    console.log(toolHelp(tool));
    return 0;
  }

  const props = tool.inputSchema.properties ?? {};
  const args = {};
  const problems = [];
  for (const [key, value] of Object.entries(raw)) {
    const field = props[key];
    if (!field) {
      console.error(`Unknown parameter "--${key}" for ${tool.name}. Run \`slack-mcp help ${tool.name}\`.`);
      return 1;
    }
    args[key] = coerce(field, value);
    if (!matches(field, args[key])) problems.push(`  --${key}: expected ${typeName(field)}`);
  }
  for (const name of tool.inputSchema.required ?? []) {
    if (args[name] === undefined) problems.push(`  --${name}: required`);
  }
  if (problems.length) {
    console.error(`Invalid arguments for ${tool.name}:`);
    for (const p of problems) console.error(p);
    console.error(`\nRun \`slack-mcp help ${tool.name}\` for the full parameter list.`);
    return 1;
  }

  const result = await call(tool.name, args);
  const text = result.content.map((c) => c.text).join('\n');
  if (result.isError) {
    console.error(text);
    return 1;
  }
  console.log(text);
  return 0;
}
