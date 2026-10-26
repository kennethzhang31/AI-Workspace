// Orchestration spike 1/3 (Codex): which tools a live thread exposes to the model.
// Local wire inspection only. A dummy provider captures the Responses request; no account
// credentials or external inference are used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

if (process.argv.length !== 3 || process.argv[2] !== '--run') {
  process.stderr.write('Usage: node tests/spikes/orchestration-codex-catalog.mjs --run\n');
  process.exit(2);
}

const dynamicTools = [
  {
    type: 'function',
    name: 'task_report',
    description: 'Spike tool.',
    inputSchema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
  },
];
let directory, server;
const children = [];
const captures = [];
try {
  directory = await mkdtemp(join(tmpdir(), 'aiws-orch-catalog-'));
  const home = join(directory, 'home');
  const cwd = join(directory, 'scratch');
  await mkdir(home, { mode: 0o700 });
  await mkdir(cwd, { mode: 0o700 });
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk.toString();
    if (process.env.SPIKE_DEBUG)
      process.stderr.write(`${req.method} ${req.url} ${body.slice(0, 300)}\n`);
    if (req.method === 'POST' && req.url.endsWith('/responses')) captures.push(JSON.parse(body));
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"local catalog inspection finished"}}');
  });
  await new Promise((accept) => server.listen(0, '127.0.0.1', accept));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const config = [
    'analytics.enabled=false',
    'model_provider="catalog_probe"',
    'model_providers.catalog_probe.name="Local catalog inspection"',
    `model_providers.catalog_probe.base_url="${base}"`,
    'model_providers.catalog_probe.env_key="AIWS_DUMMY_KEY"',
    'model_providers.catalog_probe.wire_api="responses"',
    'model_providers.catalog_probe.supports_websockets=false',
    'model_providers.catalog_probe.request_max_retries=0',
    'model_providers.catalog_probe.stream_max_retries=0',
  ];
  const start = (extra = []) => {
    const child = spawn(
      'codex',
      ['app-server', ...[...config, ...extra].flatMap((value) => ['-c', value])],
      {
        cwd,
        env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH, AIWS_DUMMY_KEY: 'local' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    child.stderr.resume();
    const pending = new Map();
    let sequence = 0;
    createInterface({ input: child.stdout }).on('line', (line) => {
      const value = JSON.parse(line);
      const item = value.method ? undefined : pending.get(value.id);
      if (item) {
        pending.delete(value.id);
        value.error ? item.reject(new Error(value.error.message)) : item.resolve(value.result);
      }
    });
    const rpc = (method, params) =>
      Promise.race([
        new Promise((resolve, reject) => {
          const id = ++sequence;
          pending.set(id, { resolve, reject });
          child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
        }),
        delay(15000).then(() => {
          throw new Error(`${method} deadline`);
        }),
      ]);
    return { child, rpc };
  };
  const capture = async (connection, threadId) => {
    const before = captures.length;
    await connection.rpc('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'Say hello.', text_elements: [] }],
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
    const deadline = Date.now() + 20000;
    while (captures.length === before && Date.now() < deadline) await delay(25);
    const body = captures[before];
    assert.ok(body, 'no model request captured');
    await delay(500);
    // Tools arrive both as top-level `tools` and as namespaced `additional_tools` input items.
    const names = [];
    const walk = (tools, prefix) => {
      for (const tool of tools ?? []) {
        if (tool.type === 'namespace') walk(tool.tools, `${tool.name}.`);
        else names.push(`${prefix}${tool.name ?? tool.function?.name ?? tool.type}`);
        // Code mode nests callable tools inside `exec` as `### \`name\`` declarations.
        if (tool.name === 'exec' && typeof tool.description === 'string')
          for (const match of tool.description.matchAll(/^### `([^`]+)`/gm))
            names.push(`${prefix}exec:${match[1]}`);
      }
    };
    walk(body.tools, '');
    for (const item of body.input ?? []) if (item.type === 'additional_tools') walk(item.tools, '');
    return [...new Set(names)];
  };
  const open = async (experimentalApi, extra) => {
    const connection = start(extra);
    await connection.rpc('initialize', {
      clientInfo: { name: 'ai_workspace_spike', version: '0.0.0' },
      capabilities: { experimentalApi, requestAttestation: false },
    });
    connection.child.stdin.write('{"method":"initialized","params":{}}\n');
    return connection;
  };
  const threadParams = {
    cwd,
    model: 'gpt-6.1-sol',
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    serviceName: 'ai_workspace',
  };
  const disabled = { agents: { enabled: false } };

  const first = await open(true);
  const defaults = await first.rpc('thread/start', threadParams);
  const defaultTools = await capture(first, defaults.thread.id);
  const configured = await first.rpc('thread/start', {
    ...threadParams,
    dynamicTools,
    config: disabled,
  });
  const configuredTools = await capture(first, configured.thread.id);
  first.child.kill('SIGKILL');

  // A fresh process resuming the thread, as after an idle release or engine restart.
  const second = await open(true);
  await second.rpc('thread/resume', {
    ...threadParams,
    threadId: configured.thread.id,
    config: disabled,
    excludeTurns: true,
  });
  const resumedTools = await capture(second, configured.thread.id);
  second.child.kill('SIGKILL');

  // Process-level overrides, as the managed adapter passes them.
  const processDisabled = [
    'features.multi_agent=false',
    'features.multi_agent_v2=false',
    'features.multi_agent_v2_dynamic_tools=false',
  ];
  const agentsDisabled = await open(true, ['agents.enabled=false']);
  const agentless = await agentsDisabled.rpc('thread/start', { ...threadParams, dynamicTools });
  const agentlessTools = await capture(agentsDisabled, agentless.thread.id);
  agentsDisabled.child.kill('SIGKILL');
  const fourth = await open(true, processDisabled);
  const flagged = await fourth.rpc('thread/start', { ...threadParams, dynamicTools });
  const flaggedTools = await capture(fourth, flagged.thread.id);
  fourth.child.kill('SIGKILL');

  // dynamicTools without the experimental capability.
  const third = await open(false);
  let stableError = null;
  try {
    await third.rpc('thread/start', { ...threadParams, dynamicTools });
  } catch (error) {
    stableError = error.message;
  }
  third.child.kill('SIGKILL');

  const delegation = (names) =>
    names.filter((name) => /agent|spawn|collab|delegate|wait|close_agent|send_input/i.test(name));
  process.stdout.write(
    `${JSON.stringify(
      {
        defaultTools: defaultTools.filter((name) => !name.includes('exec:')),
        defaultDelegationTools: delegation(defaultTools),
        threadConfigDelegationTools: delegation(configuredTools),
        dynamicToolExposed: configuredTools.some((name) => name.endsWith('task_report')),
        dynamicToolAfterResume: resumedTools.some((name) => name.endsWith('task_report')),
        resumedDelegationTools: delegation(resumedTools),
        featureFlagDelegationTools: delegation(flaggedTools),
        agentsDisabledFlagDelegationTools: delegation(agentlessTools),
        dynamicToolsWithoutExperimentalApi: stableError ?? 'accepted',
      },
      null,
      2,
    )}\n`,
  );
} catch (error) {
  process.stderr.write(`${JSON.stringify({ result: 'failed', error: error.message })}\n`);
  process.exitCode = 1;
} finally {
  for (const child of children) child.kill('SIGKILL');
  if (server) {
    server.closeAllConnections();
    await new Promise((accept) => server.close(accept));
  }
  if (directory) await rm(directory, { recursive: true, force: true });
}
