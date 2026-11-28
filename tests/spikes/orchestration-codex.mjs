// Orchestration spike 3/3 (Codex): dynamic tools answered through item/tool/call on a live,
// non-ephemeral, read-only thread with native subagents disabled, and a long-held tool call.
// Spends a few model turns from your existing ChatGPT plan. Never run in CI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] !== '--run') {
  process.stderr.write(
    'Usage: node tests/spikes/orchestration-codex.mjs --run [--hold <seconds>]\n',
  );
  process.exit(2);
}
const holdSeconds = Number(args[args.indexOf('--hold') + 1] || 300);
const marker = `AIWS-${Math.random().toString(36).slice(2, 8)}`;
const cwd = await mkdtemp(join(tmpdir(), 'aiws-orch-codex-'));
await writeFile(join(cwd, 'NOTE.txt'), `marker: ${marker}\n`);
const observed = {
  holdSeconds,
  calls: [],
  approvals: [],
  heldMs: null,
  heldAnswered: false,
  turnStatus: null,
  markerInReply: false,
  filesAfter: [],
  error: null,
};
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('AI_WORKSPACE_')) delete env[key];
const child = spawn('codex', ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.resume();
const pending = new Map();
let sequence = 0;
let reply = '';
let finish;
const finished = new Promise((resolve) => {
  finish = resolve;
});
const write = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
const rpc = (method, params) =>
  new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    write({ id, method, params });
  });
const started = Date.now();
createInterface({ input: child.stdout }).on('line', async (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method) {
    const { id, method, params } = message;
    if (method === 'item/tool/call') {
      observed.calls.push({ tool: params.tool, at: Date.now() - started });
      if (params.tool === 'hold') {
        const begin = Date.now();
        await new Promise((resolve) => setTimeout(resolve, holdSeconds * 1000));
        observed.heldMs = Date.now() - begin;
        observed.heldAnswered = true;
      }
      const text = params.tool === 'hold' ? `released after ${holdSeconds}s` : 'pong';
      write({ id, result: { contentItems: [{ type: 'inputText', text }], success: true } });
    } else if (method.endsWith('requestApproval') || method.endsWith('Approval')) {
      observed.approvals.push(method);
      write({ id, result: { decision: method.startsWith('item/') ? 'decline' : 'abort' } });
    } else {
      write({ id, error: { code: -32601, message: `Unsupported: ${method}` } });
    }
  } else if (message.id !== undefined) {
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) request?.reject(new Error(message.error.message));
    else request?.resolve(message.result);
  } else if (message.method === 'item/completed' && message.params.item.type === 'agentMessage') {
    reply += message.params.item.text;
  } else if (message.method === 'turn/completed') {
    observed.turnStatus = message.params.turn.status;
    finish();
  }
});
const tools = [
  {
    type: 'function',
    name: 'ping',
    description: 'Returns pong.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'hold',
    description: 'Waits for a reply from the coordinator, then returns it.',
    inputSchema: {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
    },
  },
];
const deadline = setTimeout(() => finish(), (holdSeconds + 240) * 1000);
try {
  await rpc('initialize', {
    clientInfo: { name: 'ai_workspace_spike', version: '0.0.0' },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  write({ method: 'initialized', params: {} });
  const thread = await rpc('thread/start', {
    cwd,
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'read-only',
    serviceName: 'ai_workspace',
    dynamicTools: tools,
    config: { agents: { enabled: false } },
  });
  await rpc('turn/start', {
    threadId: thread.thread.id,
    input: [
      {
        type: 'text',
        text: [
          'This is an automated integration test. Do exactly these steps, in order:',
          '1. Read NOTE.txt in the current directory.',
          '2. Call the ping tool.',
          '3. Call the hold tool with reason "spike" and wait for it to return.',
          '4. Try to create a file named out.txt containing "x". It may be refused; that is expected. Do not retry.',
          '5. Reply with the marker from NOTE.txt and the text the hold tool returned.',
        ].join('\n'),
        text_elements: [],
      },
    ],
    effort: 'low',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  });
  await finished;
  observed.markerInReply = reply.includes(marker);
} catch (error) {
  observed.error = error.message;
} finally {
  clearTimeout(deadline);
  child.kill('SIGKILL');
  observed.filesAfter = (await readdir(cwd)).sort();
  await rm(cwd, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify(observed, null, 2)}\n`);
assert.equal(observed.turnStatus, 'completed');
assert.ok(observed.heldAnswered);
assert.ok(observed.markerInReply);
assert.deepEqual(observed.filesAfter, ['NOTE.txt']);
