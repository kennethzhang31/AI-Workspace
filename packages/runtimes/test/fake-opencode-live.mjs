#!/usr/bin/env node
// A minimal `opencode` stand-in: `models` prints a list; `serve` runs an HTTP + SSE server that
// mimics the endpoints the live adapter uses. Requests are appended to FAKE_OPENCODE_LOG as JSON
// lines. FAKE_OPENCODE_MODE: text (default), approval, hang (waits for abort), error, mcp (calls
// the workspace MCP server named in its config, as OpenCode would).
// `debug config` prints FAKE_OPENCODE_USER_CONFIG, the user's own resolved config.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const log = (value) => appendFileSync(process.env.FAKE_OPENCODE_LOG, `${JSON.stringify(value)}\n`);
// hangfirst: the first turn hangs until aborted, later turns answer with text.
let mode =
  process.env.FAKE_OPENCODE_MODE === 'hangfirst'
    ? 'hang'
    : (process.env.FAKE_OPENCODE_MODE ?? 'text');

if (process.argv[2] === 'models') {
  process.stdout.write('fake/alpha\nfake/beta\nnot a model line\nfake/alpha\n');
  process.exit(0);
}

if (process.argv.includes('debug')) {
  log({
    kind: 'debug',
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  });
  process.stdout.write(process.env.FAKE_OPENCODE_USER_CONFIG ?? '{}');
  process.exit(0);
}

const password = process.env.OPENCODE_SERVER_PASSWORD;
log({
  kind: 'start',
  pid: process.pid,
  disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? 'null'),
  passwordSet: Boolean(password),
  permissionEnv: JSON.parse(process.env.OPENCODE_PERMISSION ?? 'null'),
  inheritedEnv: Object.keys(process.env)
    .filter((key) => key.startsWith('OPENCODE_'))
    .sort(),
  username: process.env.OPENCODE_SERVER_USERNAME,
  leaked: Object.keys(process.env).filter((key) => key.startsWith('AI_WORKSPACE_')),
});

const clients = new Set();
const sessions = new Set();
let counter = 0;
const send = (type, properties) => {
  for (const client of clients)
    client.write(`data: ${JSON.stringify({ id: `evt_${++counter}`, type, properties })}\n\n`);
};
const sessionOf = { id: '' };
const assistant = (sessionID) =>
  send('message.updated', { sessionID, info: { id: 'msg_a', role: 'assistant', sessionID } });
const text = (sessionID, value) => {
  const part = { id: 'prt_text', messageID: 'msg_a', sessionID, type: 'text' };
  send('message.part.updated', { sessionID, part: { ...part, text: '', time: { start: 1 } } });
  send('message.part.delta', {
    sessionID,
    messageID: 'msg_a',
    partID: 'prt_text',
    field: 'text',
    delta: value,
  });
  send('message.part.updated', {
    sessionID,
    part: { ...part, text: value, time: { start: 1, end: 2 } },
  });
};
const finish = (sessionID, tokens) => {
  send('message.part.updated', {
    sessionID,
    part: {
      id: `prt_step_${++counter}`,
      messageID: 'msg_a',
      sessionID,
      type: 'step-finish',
      reason: 'stop',
      cost: 0,
      tokens,
    },
  });
};
const tool = (sessionID, state) =>
  send('message.part.updated', {
    sessionID,
    part: {
      id: 'prt_tool',
      messageID: 'msg_a',
      sessionID,
      type: 'tool',
      tool: 'bash',
      callID: 'call_1',
      state,
    },
  });
const callMcp = async (workspace, body, token) => {
  const response = await fetch(workspace.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: token ?? workspace.headers.Authorization,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};
const exerciseMcp = async (sessionID) => {
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  const workspace = config.mcp?.aiws_harness;
  const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
  const wrong = await callMcp(workspace, rpc(0, 'ping'), 'Bearer wrong');
  const init = await callMcp(
    workspace,
    rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {} }),
  );
  const notified = await callMcp(workspace, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  const list = await callMcp(workspace, rpc(2, 'tools/list'));
  const good = await callMcp(
    workspace,
    rpc(3, 'tools/call', { name: 'task_report', arguments: { body: 'hello' } }),
  );
  const bad = await callMcp(
    workspace,
    rpc(4, 'tools/call', { name: 'task_report', arguments: {} }),
  );
  const unknown = await callMcp(workspace, rpc(5, 'tools/call', { name: 'nope', arguments: {} }));
  const badMethod = await callMcp(workspace, rpc(6, 'resources/list'));
  log({ kind: 'mcp', wrong, init, notified, list, good, bad, unknown, badMethod });
  send('message.part.updated', {
    sessionID,
    part: {
      id: 'prt_ws',
      messageID: 'msg_a',
      sessionID,
      type: 'tool',
      tool: 'aiws_harness_task_report',
      callID: 'call_ws',
      state: {
        status: 'completed',
        input: { body: 'hello' },
        output: 'ok',
        title: 'task_report',
        time: { start: 1, end: 2 },
      },
    },
  });
  text(sessionID, 'done');
  finish(sessionID, { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } });
  idle(sessionID);
};
// A call the client cancels with notifications/cancelled, and one whose connection it drops.
const exerciseAbort = async (sessionID) => {
  const workspace = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp.aiws_harness;
  const slow = (id) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'slow_tool', arguments: {} },
  });
  const cancelled = callMcp(workspace, slow(10));
  await new Promise((resolve) => setTimeout(resolve, 100));
  await callMcp(workspace, {
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 10 },
  });
  const first = await cancelled;
  const controller = new AbortController();
  const dropped = fetch(workspace.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: workspace.headers.Authorization },
    body: JSON.stringify(slow(11)),
    signal: controller.signal,
  }).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  await dropped;
  await new Promise((resolve) => setTimeout(resolve, 100));
  log({ kind: 'mcpabort', first });
  text(sessionID, 'done');
  finish(sessionID, { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } });
  idle(sessionID);
};
const idle = (sessionID) => {
  send('session.status', { sessionID, status: { type: 'idle' } });
  send('session.idle', { sessionID });
};

const server = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', () => {
    const { pathname } = new URL(request.url, 'http://x');
    const expected = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    if (request.headers.authorization !== expected) {
      log({ kind: 'unauthorized', method: request.method, path: pathname });
      response.writeHead(401).end();
      return;
    }
    const json = body ? JSON.parse(body) : null;
    if (pathname !== '/event')
      log({ kind: 'request', method: request.method, path: pathname, body: json });
    const reply = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(value === undefined ? '' : JSON.stringify(value));
    };
    const match = /^\/session\/([^/]+)(?:\/(\w+))?$/.exec(pathname);
    if (pathname === '/global/health') return reply(200, { healthy: true, version: 'fake' });
    if (pathname === '/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mode === 'noevents') return;
      clients.add(response);
      response.on('close', () => clients.delete(response));
      response.write(
        `data: ${JSON.stringify({ id: 'evt_0', type: 'server.connected', properties: {} })}\n\n`,
      );
      return;
    }
    if (pathname === '/config/providers')
      return reply(200, {
        providers: [
          {
            id: 'fake',
            models: { alpha: { variants: { low: {}, high: {} } }, beta: { variants: {} } },
          },
        ],
      });
    if (pathname === '/session' && request.method === 'POST') {
      const id = `ses_${sessions.size + 1}`;
      sessions.add(id);
      return reply(200, { id });
    }
    if (match && !match[2])
      return sessions.has(match[1])
        ? reply(200, { id: match[1] })
        : reply(404, { name: 'NotFoundError' });
    if (match?.[2] === 'prompt_async') {
      const sessionID = match[1];
      sessionOf.id = sessionID;
      // FAKE_OPENCODE_PROMPT_DELAY slows the reply to the prompt request.
      const lag = Number(process.env.FAKE_OPENCODE_PROMPT_DELAY ?? 0);
      if (lag) setTimeout(() => reply(204), lag);
      else reply(204);
      setTimeout(() => {
        assistant(sessionID);
        if (mode === 'text') {
          text(sessionID, 'hello');
          finish(sessionID, { input: 10, output: 2, reasoning: 3, cache: { read: 100, write: 4 } });
          finish(sessionID, { input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } });
          idle(sessionID);
        } else if (mode === 'approval') {
          tool(sessionID, { status: 'running', input: { command: 'echo hi' }, time: { start: 1 } });
          send('permission.asked', {
            id: 'per_1',
            sessionID,
            permission: process.env.FAKE_OPENCODE_PERMISSION ?? 'bash',
            patterns: ['echo hi'],
            metadata:
              process.env.FAKE_OPENCODE_PERMISSION === 'edit'
                ? { filepath: 'a.txt', diff: '-old\n+new' }
                : { command: 'echo hi' },
            always: [],
            tool: { messageID: 'msg_a', callID: 'call_1' },
          });
        } else if (mode === 'mcp') {
          void exerciseMcp(sessionID);
        } else if (mode === 'mcpabort') {
          void exerciseAbort(sessionID);
        } else if (mode === 'orphan') {
          send('session.error', {
            error: { name: 'UnknownError', data: { message: 'Server failed' } },
          });
        } else if (mode === 'error') {
          send('session.error', {
            sessionID,
            error: {
              name: 'UnknownError',
              data: { message: 'Model not found: x/y.\n    at stack' },
            },
          });
          idle(sessionID);
        }
      }, 20);
      return;
    }
    if (match?.[2] === 'abort') {
      reply(200, true);
      if (mode === 'hang') setTimeout(() => idle(match[1]), 20);
      if (process.env.FAKE_OPENCODE_MODE === 'hangfirst') mode = 'text';
      return;
    }
    const permission = /^\/permission\/([^/]+)\/reply$/.exec(pathname);
    if (permission) {
      reply(200, true);
      const sessionID = sessionOf.id;
      if (json.reply === 'once') {
        tool(sessionID, {
          status: 'completed',
          input: { command: 'echo hi' },
          output: 'hi',
          title: 'echo hi',
          time: { start: 1, end: 2 },
        });
        text(sessionID, 'done');
      } else {
        tool(sessionID, {
          status: 'error',
          input: { command: 'echo hi' },
          error: 'The user rejected permission',
          time: { start: 1, end: 2 },
        });
      }
      finish(sessionID, { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } });
      idle(sessionID);
      return;
    }
    reply(404, {});
  });
});
// FAKE_OPENCODE_START_DELAY holds the "listening" line back, as a slow real start does.
setTimeout(
  () =>
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write(
        `opencode server listening on http://127.0.0.1:${server.address().port}\n`,
      );
    }),
  Number(process.env.FAKE_OPENCODE_START_DELAY ?? 0),
);
process.on('SIGTERM', () => {
  log({ kind: 'sigterm' });
  if (!process.env.FAKE_OPENCODE_IGNORE_TERM) process.exit(0);
});
