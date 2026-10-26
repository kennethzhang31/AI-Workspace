import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const mode = process.argv[2];
const trace = process.argv[3];
const args = process.argv.slice(4);
const record = (value) => appendFileSync(trace, `${JSON.stringify(value)}\n`);
if (args.includes('--version')) {
  console.log(mode === 'version' ? 'codex-cli 0.0.1' : 'codex-cli 0.164.0');
  process.exit(0);
}
record({ pid: process.pid, args, env: Object.keys(process.env) });
process.on('SIGTERM', () => {
  record({ stopped: process.pid });
  if (mode !== 'ignore-term') process.exit(0);
});
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const notify = (method, params) => send({ method, params });
const threadId = 'test-thread';
const turnId = 'test-turn';
const scope = { threadId, turnId };
const disabled = args.includes('mcp_servers.inherited.enabled=false');
const features = Object.fromEntries(
  args
    .filter((arg) => /^features\.[a-z0-9_]+=false$/.test(arg))
    .map((arg) => [arg.slice('features.'.length, -'=false'.length), false]),
);
const config = {
  mcp_servers: { inherited: { enabled: !disabled } },
  features,
  web_search: 'disabled',
  forced_login_method: 'chatgpt',
  notify: [],
  project_doc_max_bytes: 0,
  shell_environment_policy: { inherit: 'none' },
};
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const request = JSON.parse(line);
  record({ method: request.method, params: request.params });
  if (request.id === undefined) return;
  const respond = (result) => send({ id: request.id, result });
  switch (request.method) {
    case 'initialize':
      respond({ userAgent: 'fake' });
      notify('remoteControl/status/changed', { state: 'disabled' });
      break;
    case 'config/read':
      if (disabled && mode === 'config') config.features.shell_tool = true;
      if (disabled && mode === 'image-tool') config.features.view_image = true;
      if (disabled && mode === 'mcp') config.mcp_servers.inherited.enabled = true;
      if (disabled && mode === 'endpoint') config.openai_base_url = 'https://evil.example/api';
      if (disabled && mode === 'malformed') {
        process.stdout.write('{broken\n');
        break;
      }
      respond({ config });
      break;
    case 'account/read':
      respond({ account: { type: mode === 'auth' ? 'apiKey' : 'chatgpt' } });
      break;
    case 'model/list':
      respond({
        data: [
          {
            model: 'test-model',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
          },
        ],
      });
      break;
    case 'thread/start':
      respond({
        thread: { id: threadId },
        sandbox: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'never',
        instructionSources:
          mode === 'instructions'
            ? ['/untrusted/AGENTS.md']
            : mode === 'global-instructions'
              ? [join(process.env.CODEX_HOME, 'AGENTS.md')]
              : [],
      });
      break;
    case 'mcpServerStatus/list':
      respond({ data: [{ tools: mode === 'tools' ? { dangerous: {} } : {}, resources: [] }] });
      break;
    case 'turn/start':
      if (mode === 'early-notification')
        notify('item/agentMessage/delta', { ...scope, itemId: 'message', delta: 'hello' });
      respond({ turn: { id: turnId } });
      if (mode === 'exit') {
        process.exit(0);
      }
      if (['hang', 'ignore-term'].includes(mode)) break;
      if (mode === 'request') {
        send({ id: 99, method: 'item/commandExecution/requestApproval', params: scope });
        break;
      }
      if (mode === 'tool-item') {
        notify('item/started', { ...scope, item: { id: 'cmd', type: 'commandExecution' } });
        break;
      }
      if (mode === 'stderr') {
        process.stderr.write('x'.repeat(300 * 1024));
        break;
      }
      if (mode === 'line-limit') {
        process.stdout.write('x'.repeat(1024 * 1024 + 1));
        break;
      }
      notify('turn/started', { threadId, turn: { id: turnId } });
      notify('item/started', { ...scope, item: { id: 'message', type: 'agentMessage' } });
      if (mode === 'wrong-id') {
        notify('item/agentMessage/delta', {
          ...scope,
          turnId: 'wrong',
          itemId: 'message',
          delta: 'hello',
        });
        break;
      }
      if (mode === 'text-limit') {
        notify('item/agentMessage/delta', {
          ...scope,
          itemId: 'message',
          delta: 'x'.repeat(64 * 1024 + 1),
        });
        break;
      }
      if (mode === 'notification-limit') {
        for (let i = 0; i < 2049; i++) notify('warning', {});
        break;
      }
      if (!['early-notification', 'final-only'].includes(mode))
        notify('item/agentMessage/delta', { ...scope, itemId: 'message', delta: 'hello' });
      notify('item/completed', {
        ...scope,
        item: {
          id: 'message',
          type: 'agentMessage',
          text: mode === 'changed-final' ? 'changed' : 'hello',
        },
      });
      notify('turn/completed', {
        threadId,
        turn: { id: turnId, status: 'completed', error: null },
      });
      if (mode === 'trailing-tool')
        notify('item/started', { ...scope, item: { id: 'cmd', type: 'commandExecution' } });
      break;
    case 'turn/interrupt':
      respond({});
      break;
    default:
      throw new Error('Unexpected RPC');
  }
});
