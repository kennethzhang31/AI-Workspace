#!/usr/bin/env node
// A minimal live `codex app-server` stand-in: every turn calls one dynamic tool, then replies
// with the tool's output. Received messages are appended to FAKE_CODEX_LOG as JSON lines.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (value) => appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify(value)}\n`);
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let next = 1000;
// FAKE_CODEX_USAGE: a JSON array with one entry per turn, {before, after} cumulative totals sent
// as `thread/tokenUsage/updated` before / after `turn/completed`; `child` is sent for another
// thread just before it completes.
let turns = 0;
const usage = (threadId, total) =>
  total &&
  send({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId: 'turn-1',
      tokenUsage: { total, last: total, modelContextWindow: 1e5 },
    },
  });
const waiting = new Map();
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  log(message);
  if (message.method === undefined && waiting.has(message.id)) {
    waiting.get(message.id)(message.result);
    waiting.delete(message.id);
    return;
  }
  const { id, method, params } = message;
  if (method === 'initialize') send({ id, result: {} });
  else if (method === 'config/read')
    send({
      id,
      result: { config: { mcp_servers: JSON.parse(process.env.FAKE_CODEX_MCP ?? '{}') } },
    });
  else if (method === 'model/list') {
    // Two pages, so callers must follow `nextCursor`.
    const pages = {
      '': {
        data: [
          {
            model: 'fake-sol',
            displayName: 'Fake Sol',
            description: 'Workhorse',
            isDefault: true,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }],
          },
        ],
        nextCursor: 'page-2',
      },
      'page-2': {
        data: [
          {
            model: 'fake-luna',
            displayName: 'Fake Luna',
            description: '',
            isDefault: false,
            defaultReasoningEffort: 'ultra',
            supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
          },
        ],
        nextCursor: null,
      },
    };
    send({ id, result: pages[params.cursor ?? ''] });
  } else if (method === 'skills/list')
    // Skills the fake Codex lists for the folder, from FAKE_CODEX_SKILLS (a JSON array).
    send({
      id,
      result: {
        data: [
          {
            cwd: params.cwds[0],
            skills: JSON.parse(process.env.FAKE_CODEX_SKILLS ?? '[]'),
            errors: [],
          },
        ],
      },
    });
  else if (method === 'thread/start' || method === 'thread/resume')
    send({ id, result: { thread: { id: params.threadId ?? 'thread-1' }, model: 'fake-model' } });
  else if (method === 'turn/start') {
    send({ id, result: { turn: { id: 'turn-1' } } });
    const call = next++;
    waiting.set(call, (result) => {
      const text = result.contentItems.map((item) => item.text).join('');
      send({
        method: 'item/completed',
        params: {
          threadId: params.threadId,
          item: { type: 'agentMessage', id: 'm1', text: `tool said ${text} (${result.success})` },
        },
      });
      const planned = JSON.parse(process.env.FAKE_CODEX_USAGE ?? '[]')[turns++] ?? {};
      usage(params.threadId, planned.before);
      usage('child-thread', planned.child);
      send({
        method: 'turn/completed',
        params: { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed' } },
      });
      usage(params.threadId, planned.after);
    });
    send({
      id: call,
      method: 'item/tool/call',
      params: {
        threadId: params.threadId,
        turnId: 'turn-1',
        callId: 'c1',
        namespace: null,
        tool: process.env.FAKE_CODEX_TOOL ?? 'task_report',
        arguments: JSON.parse(process.env.FAKE_CODEX_ARGS ?? '{"kind":"finding","body":"x"}'),
      },
    });
  }
});
