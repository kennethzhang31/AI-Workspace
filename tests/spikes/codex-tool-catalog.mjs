// Local wire inspection only. No personal auth or external inference endpoint is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { CODEX_TEXT_SETTINGS } from '../../packages/runtimes/src/codex.js';

if (process.argv.length !== 3 || process.argv[2] !== '--run') {
  process.stderr.write('Usage: node --import tsx tests/spikes/codex-tool-catalog.mjs --run\n');
  process.exit(2);
}
let directory,
  child,
  server,
  stage = 'setup';
try {
  directory = await mkdtemp(join(tmpdir(), 'aiws-codex-catalog-'));
  const home = join(directory, 'home'),
    cwd = join(directory, 'scratch');
  await mkdir(home, { mode: 0o700 });
  await mkdir(cwd, { mode: 0o700 });
  let capture;
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk.toString();
      if (body.length > 2 * 1024 * 1024) {
        req.destroy();
        return;
      }
    }
    if (req.method === 'POST') capture = JSON.parse(body);
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"local catalog inspection finished"}}');
  });
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', accept);
  });
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const config = CODEX_TEXT_SETTINGS.filter((item) => !item.startsWith('forced_login_method='));
  config.push(
    'model_provider="catalog_probe"',
    'model_providers.catalog_probe.name="Local catalog inspection"',
    `model_providers.catalog_probe.base_url="${base}"`,
    'model_providers.catalog_probe.env_key="AIWS_DUMMY_KEY"',
    'model_providers.catalog_probe.wire_api="responses"',
    'model_providers.catalog_probe.supports_websockets=false',
  );
  child = spawn('codex', ['app-server', '--stdio', ...config.flatMap((value) => ['-c', value])], {
    cwd,
    env: {
      HOME: home,
      CODEX_HOME: home,
      PATH: process.env.PATH,
      AIWS_DUMMY_KEY: 'local-not-a-real-key',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const pending = new Map();
  let sequence = 0;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const value = JSON.parse(line);
    const item = pending.get(value.id);
    if (item) {
      pending.delete(value.id);
      value.error ? item.reject(new Error('rpc')) : item.resolve(value.result);
    }
  });
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  const bounded = (promise) =>
    Promise.race([
      promise,
      delay(15000).then(() => {
        throw new Error('deadline');
      }),
    ]);
  stage = 'initialize';
  await bounded(
    rpc('initialize', { clientInfo: { name: 'ai_workspace_catalog_probe', version: '0.0.0' } }),
  );
  child.stdin.write('{"method":"initialized","params":{}}\n');
  stage = 'thread';
  const thread = await bounded(
    rpc('thread/start', {
      cwd,
      model: 'gpt-6.1-sol',
      modelProvider: 'catalog_probe',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
      baseInstructions: 'Reply only. No tools.',
    }),
  );
  stage = 'turn';
  await bounded(
    rpc('turn/start', {
      threadId: thread.thread.id,
      input: [{ type: 'text', text: 'List no files and call no tools. Say hello.' }],
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      effort: 'low',
    }),
  );
  const deadline = Date.now() + 20000;
  while (!capture && Date.now() < deadline) await delay(25);
  assert.ok(capture);
  const tools = capture.tools ?? [];
  const names = tools.map((tool) => tool.name ?? tool.function?.name ?? tool.type);
  process.stdout.write(
    `${JSON.stringify({ runtime: 'codex', provider: 'local-dummy', toolCount: tools.length, toolNames: names })}\n`,
  );
  assert.equal(tools.length, 0);
} catch {
  process.stderr.write(`${JSON.stringify({ result: 'failed', stage })}\n`);
  process.exitCode = 1;
} finally {
  if (child) {
    const stopped = new Promise((accept) => child.once('exit', accept));
    child.kill('SIGKILL');
    await stopped;
  }
  if (server) {
    server.closeAllConnections();
    await new Promise((accept) => server.close(accept));
  }
  if (directory) await rm(directory, { recursive: true, force: true });
}
