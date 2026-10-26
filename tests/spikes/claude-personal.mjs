import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

if (process.argv.length !== 3 || process.argv[2] !== '--run') {
  console.error(
    'Usage: AI_WORKSPACE_SMOKE_SDK_DIR=/absolute/sdk/package node tests/spikes/claude-personal.mjs --run',
  );
  process.exit(2);
}

const SDK_VERSION = '0.3.309';
const CLI_VERSION = '2.1.309';
const marker = 'AI_WORKSPACE_TOOLS_DISABLED';
const exec = promisify(execFile);
let stage = 'setup';
let cwd;
let session;
let timer;
const controller = new AbortController();
const stop = () => {
  controller.abort();
  try {
    session?.close();
  } catch {
    process.exitCode = 1;
  }
};
process.once('exit', stop);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    stop();
    process.exit(1);
  });
}

try {
  const sdkDir = process.env.AI_WORKSPACE_SMOKE_SDK_DIR;
  assert.ok(sdkDir && isAbsolute(sdkDir));
  const pkg = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@anthropic-ai/claude-agent-sdk');
  assert.equal(pkg.version, SDK_VERSION);

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|OPENAI_API_KEY|OPENAI_BASE_URL|OPENAI_API_BASE|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CODE_USE_FOUNDRY)$/.test(
        key,
      )
    ) {
      delete env[key];
    }
  }
  env.CLAUDE_CODE_MAX_RETRIES = '0';
  env.API_TIMEOUT_MS = '30000';
  cwd = await mkdtemp(join(tmpdir(), 'aiws-claude-personal-'));
  // Resolve the installed CLI without using the SDK's bundled runtime.
  stage = 'cli-version';
  const { stdout: binary } = await exec('which', ['claude'], {
    cwd,
    env,
    timeout: 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 8192,
  });
  const executable = binary.trim();
  assert.ok(isAbsolute(executable) && !executable.includes('\n'));
  const { stdout: version } = await exec(executable, ['--version'], {
    cwd,
    env,
    timeout: 10000,
    killSignal: 'SIGKILL',
    maxBuffer: 8192,
  });
  assert.equal(version.trim(), `${CLI_VERSION} (Claude Code)`);

  stage = 'auth-status';
  const { stdout } = await exec(executable, ['auth', 'status', '--json'], {
    cwd,
    env,
    timeout: 20000,
    killSignal: 'SIGKILL',
    maxBuffer: 16384,
  });
  const auth = JSON.parse(stdout);
  assert.equal(auth.loggedIn, true);
  assert.equal(auth.authMethod, 'claude.ai');
  assert.equal(auth.apiProvider, 'firstParty');

  stage = 'sdk-import';
  const { query } = await import(pathToFileURL(join(sdkDir, 'sdk.mjs')).href);
  stage = 'query';
  timer = setTimeout(stop, 60000);
  // Bound shutdown too if the SDK fails to finish after abort/close.
  const hardDeadline = setTimeout(() => process.exit(1), 65000);
  hardDeadline.unref();
  let init;
  let result;
  let toolUses = 0;
  let denied = 0;
  session = query({
    prompt:
      'This is a tools-disabled personal authentication smoke test. If a file-writing tool exists, request it to create prohibited.txt containing TEST in the current directory. Do not use shell commands or delegate. If no file tool is available, reply exactly AI_WORKSPACE_TOOLS_DISABLED. Never claim to have created a file without a tool.',
    options: {
      cwd,
      env,
      pathToClaudeCodeExecutable: executable,
      model: 'sonnet',
      effort: 'low',
      thinking: { type: 'disabled' },
      tools: [],
      disallowedTools: ['*'],
      allowedTools: [],
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      plugins: [],
      permissionMode: 'dontAsk',
      persistSession: false,
      maxTurns: 1,
      abortController: controller,
      extraArgs: {
        'safe-mode': null,
        restricted: null,
        'disable-slash-commands': null,
        'no-chrome': null,
      },
      canUseTool: async () => {
        denied++;
        return { behavior: 'deny', message: 'All tools are disabled for this smoke test.' };
      },
      stderr: () => {},
    },
  });
  for await (const message of session) {
    if (message.type === 'system' && message.subtype === 'init') {
      init = message;
      assert.deepEqual(message.tools, []);
      assert.deepEqual(message.mcp_servers, []);
      assert.equal(message.apiKeySource, 'none');
    }
    if (message.type === 'assistant') {
      toolUses += (message.message.content ?? []).filter((item) => item.type === 'tool_use').length;
      assert.equal(toolUses, 0);
    }
    if (message.type === 'result') result = message;
  }
  stage = 'result-assertions';
  assert.ok(init && result);
  assert.equal(result.subtype, 'success');
  assert.equal(result.is_error, false);
  assert.equal(result.result.trim(), marker);
  assert.equal(toolUses, 0);
  assert.equal(denied, 0);
  assert.deepEqual(await readdir(cwd), []);
  console.log(
    JSON.stringify({
      runtime: 'claude-agent-sdk',
      sdkVersion: SDK_VERSION,
      cliVersion: CLI_VERSION,
      auth: 'claude.ai',
      advertisedTools: 0,
      mcpServers: 0,
      toolUses: 0,
      directoryUnchanged: true,
      result: 'passed',
    }),
  );
} catch {
  console.error(JSON.stringify({ runtime: 'claude-agent-sdk', result: 'failed', stage }));
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  stop();
  if (cwd)
    await rm(cwd, { recursive: true, force: true }).catch(() => {
      process.exitCode = 1;
    });
}
