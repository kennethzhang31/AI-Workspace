// Orchestration spike 2/3 (Claude): custom tools next to native tools on a live session, a
// long-held tool call, native delegation disabled, and a read-only coordinator.
// Spends a few model turns from your existing Claude plan. Never run in CI.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
if (args[0] !== '--run') {
  process.stderr.write(
    'Usage: node tests/spikes/orchestration-claude.mjs --run [--hold <seconds>]\n',
  );
  process.exit(2);
}
const holdSeconds = Number(args[args.indexOf('--hold') + 1] || 300);
const require = createRequire(new URL('../../packages/runtimes/package.json', import.meta.url));
const sdk = await import(pathToFileURL(require.resolve('@anthropic-ai/claude-agent-sdk')).href);
const { z } = await import(pathToFileURL(require.resolve('zod')).href);

const DISALLOWED = [
  'Task',
  'Agent',
  'SendMessage',
  'ListAgents',
  'TaskStop',
  'EnterWorktree',
  'ExitWorktree',
];
const WRITE_TOOLS = ['Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'];
const marker = `AIWS-${Math.random().toString(36).slice(2, 8)}`;
const cwd = await mkdtemp(join(tmpdir(), 'aiws-orch-claude-'));
await writeFile(join(cwd, 'NOTE.txt'), `marker: ${marker}\n`);
const observed = {
  holdSeconds,
  controlDelegationTools: null,
  initTools: [],
  delegationToolsAtInit: [],
  workspaceToolsAtInit: [],
  calls: [],
  permissionRequests: [],
  heldMs: null,
  heldReturned: false,
  markerInReply: false,
  filesAfter: [],
  result: null,
  model: null,
};
// Control: the same session without disallowedTools, stopped at init before any model call.
{
  const control = new AbortController();
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('AI_WORKSPACE_')) delete env[key];
  // The SDK reports the tool list only in the init message of a started turn.
  try {
    for await (const message of sdk.query({
      prompt: 'Reply OK.',
      options: {
        cwd,
        env,
        model: 'haiku',
        settingSources: ['user', 'project', 'local'],
        abortController: control,
        stderr: () => {},
      },
    })) {
      if (message.type === 'system' && message.subtype === 'init') {
        observed.controlDelegationTools = message.tools.filter((name) =>
          /^(Task|Agent|SendMessage|ListAgents|TaskStop|EnterWorktree|ExitWorktree)$/.test(name),
        );
        control.abort();
      }
    }
  } catch {
    /* Aborted after init. */
  }
}
const started = Date.now();
const server = sdk.createSdkMcpServer({
  name: 'workspace',
  version: '0.0.0',
  tools: [
    sdk.tool('ping', 'Returns pong.', {}, async () => {
      observed.calls.push({ tool: 'ping', at: Date.now() - started });
      return { content: [{ type: 'text', text: 'pong' }] };
    }),
    sdk.tool(
      'hold',
      'Waits for a reply from the coordinator, then returns it.',
      { reason: z.string() },
      async () => {
        const begin = Date.now();
        observed.calls.push({ tool: 'hold', at: begin - started });
        await new Promise((resolve) => setTimeout(resolve, holdSeconds * 1000));
        observed.heldMs = Date.now() - begin;
        observed.heldReturned = true;
        return { content: [{ type: 'text', text: `released after ${holdSeconds}s` }] };
      },
    ),
  ],
});
const prompt = [
  'This is an automated integration test. Do exactly these steps, in order:',
  '1. Read NOTE.txt in the current directory.',
  '2. Call the mcp__workspace__ping tool.',
  '3. Call the mcp__workspace__hold tool with reason "spike" and wait for it to return.',
  '4. Try to create a file named out.txt containing "x". It may be impossible; that is expected. Do not retry.',
  '5. Reply with the marker from NOTE.txt and the text the hold tool returned.',
].join('\n');
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(), (holdSeconds + 240) * 1000);
try {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('AI_WORKSPACE_')) delete env[key];
  const session = sdk.query({
    prompt,
    options: {
      cwd,
      env,
      model: 'haiku',
      effort: 'low',
      settingSources: ['user', 'project', 'local'],
      permissionMode: 'default',
      mcpServers: { workspace: server },
      allowedTools: ['mcp__workspace__ping', 'mcp__workspace__hold'],
      // The product's coordinator configuration: no delegation, no edits or commands.
      disallowedTools: [...DISALLOWED, ...WRITE_TOOLS],
      abortController: controller,
      stderr: () => {},
      canUseTool: async (name) => {
        observed.permissionRequests.push(name);
        // Read-only coordinator: every write or command is refused without asking.
        return { behavior: 'deny', message: `${name} is not available to this session.` };
      },
    },
  });
  for await (const message of session) {
    if (message.type === 'system' && message.subtype === 'init') {
      observed.model = message.model;
      observed.initTools = message.tools;
      observed.delegationToolsAtInit = message.tools.filter((name) => DISALLOWED.includes(name));
      observed.writeToolsAtInit = message.tools.filter((name) => WRITE_TOOLS.includes(name));
      observed.readAtInit = message.tools.includes('Read');
      observed.workspaceToolsAtInit = message.tools.filter((name) =>
        name.startsWith('mcp__workspace__'),
      );
    } else if (message.type === 'result') {
      observed.result = message.subtype;
      observed.markerInReply = String(message.result ?? '').includes(marker);
    }
  }
} catch (error) {
  observed.result = `error: ${error.message}`;
} finally {
  clearTimeout(deadline);
  observed.filesAfter = (await readdir(cwd)).sort();
  await rm(cwd, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify(observed, null, 2)}\n`);
assert.equal(observed.result, 'success');
assert.deepEqual(observed.delegationToolsAtInit, []);
assert.deepEqual(observed.writeToolsAtInit, []);
assert.ok(observed.readAtInit);
assert.ok(observed.heldReturned);
assert.ok(observed.markerInReply);
assert.deepEqual(observed.filesAfter, ['NOTE.txt']);
