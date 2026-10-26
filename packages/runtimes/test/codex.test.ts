import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexRuntimeError, createCodexAdapter } from '../src/codex.js';

const fixture = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
async function setup(mode = 'success') {
  const directory = await mkdtemp(join(tmpdir(), 'aiws-adapter-test-'));
  directories.push(directory);
  const cwd = await mkdtemp(join(directory, 'scratch-'));
  const trace = join(directory, 'trace.jsonl');
  const run = createCodexAdapter({ executable: process.execPath, prefix: [fixture, mode, trace] });
  return {
    run,
    cwd,
    trace: async () =>
      (await readFile(trace, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
  };
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('bounded tools-disabled Codex adapter', () => {
  it('permits only the bounded user-owned global instructions outside the scratch directory', async () => {
    const test = await setup('global-instructions');
    const home = join(test.cwd, '..', 'codex-home');
    await mkdir(home);
    await writeFile(join(home, 'AGENTS.md'), 'Use concise prose.');
    vi.stubEnv('CODEX_HOME', home);
    expect(await test.run({ cwd: test.cwd, prompt: 'hello' })).toMatchObject({
      status: 'completed',
    });
    await writeFile(join(home, 'AGENTS.md'), 'x'.repeat(32769));
    await expect(test.run({ cwd: test.cwd, prompt: 'hello' })).rejects.toBeInstanceOf(
      CodexRuntimeError,
    );
  });
  it('verifies isolated configuration before a streamed turn and awaits process termination', async () => {
    const test = await setup();
    const chunks: string[] = [];
    const names = [
      'OPENAI_API_KEY',
      'AI_WORKSPACE_RUNNER_TOKEN',
      'AI_WORKSPACE_SUPERVISOR_TOKEN',
      'ANTHROPIC_API_KEY',
      'NODE_OPTIONS',
      'ARBITRARY_SECRET',
    ];
    const previous = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = 'test-secret';
    try {
      const result = await test.run({
        cwd: test.cwd,
        prompt: 'hello',
        onText: (text) => {
          chunks.push(text);
        },
      });
      expect(result).toEqual({
        status: 'completed',
        threadId: 'test-thread',
        turnId: 'test-turn',
        model: 'test-model',
        text: 'hello',
      });
      expect(chunks).toEqual(['hello']);
      const trace = await test.trace();
      const spawned = trace.filter((row) => row.pid);
      expect(spawned).toHaveLength(2);
      expect(spawned.every((row) => names.every((name) => !row.env.includes(name)))).toBe(true);
      expect(spawned.every((row) => !alive(row.pid))).toBe(true);
      expect(spawned[1].args).toContain('mcp_servers.inherited.enabled=false');
      for (const feature of [
        'view_image',
        'computer_use',
        'browser_use',
        'image_generation',
        'skill_search',
        'code_mode_host',
        'unified_exec',
        'sleep_tool',
      ])
        expect(spawned[1].args).toContain(`features.${feature}=false`);
      const thread = trace.find((row) => row.method === 'thread/start');
      expect(thread.params).toMatchObject({
        cwd: test.cwd,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        ephemeral: true,
      });
      expect(trace.find((row) => row.method === 'turn/start').params.sandboxPolicy).toEqual({
        type: 'readOnly',
        networkAccess: false,
      });
    } finally {
      names.forEach((name, index) => {
        if (previous[index] === undefined) delete process.env[name];
        else process.env[name] = previous[index];
      });
    }
  });
  it.each([
    'config',
    'image-tool',
    'mcp',
    'endpoint',
    'auth',
    'instructions',
    'tools',
    'malformed',
    'version',
  ])('fails closed before inference for %s mismatch', async (mode) => {
    const test = await setup(mode);
    await expect(test.run({ cwd: test.cwd, prompt: 'hello' })).rejects.toBeInstanceOf(
      CodexRuntimeError,
    );
    if (mode !== 'version') {
      const trace = await test.trace();
      expect(trace.some((row) => row.method === 'turn/start')).toBe(false);
      expect(trace.filter((row) => row.pid).every((row) => !alive(row.pid))).toBe(true);
    }
  });
  it.each([
    'request',
    'tool-item',
    'wrong-id',
    'text-limit',
    'stderr',
    'line-limit',
    'notification-limit',
    'exit',
    'changed-final',
    'trailing-tool',
  ])('rejects %s without accepting a successful turn', async (mode) => {
    const test = await setup(mode);
    await expect(test.run({ cwd: test.cwd, prompt: 'hello' })).rejects.toBeInstanceOf(
      CodexRuntimeError,
    );
    expect((await test.trace()).filter((row) => row.pid).every((row) => !alive(row.pid))).toBe(
      true,
    );
  });
  it('retains bounded notifications that precede the turn/start response', async () => {
    const test = await setup('early-notification');
    expect(await test.run({ cwd: test.cwd, prompt: 'hello' })).toMatchObject({
      status: 'completed',
      text: 'hello',
    });
  });
  it.each(['hang', 'ignore-term'])('cancels %s only after the process exits', async (mode) => {
    const test = await setup(mode);
    const controller = new AbortController();
    const running = test.run({ cwd: test.cwd, prompt: 'hello', signal: controller.signal });
    for (let i = 0; i < 100; i++) {
      const trace = await test.trace().catch(() => []);
      if (trace.some((row) => row.method === 'turn/start')) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    controller.abort();
    expect(await running).toMatchObject({ status: 'interrupted' });
    const trace = await test.trace();
    expect(trace.some((row) => row.method === 'turn/interrupt')).toBe(true);
    expect(trace.filter((row) => row.pid).every((row) => !alive(row.pid))).toBe(true);
  });
  it('delivers final text even when the runtime does not emit deltas', async () => {
    const test = await setup('final-only');
    const chunks: string[] = [];
    expect(
      await test.run({
        cwd: test.cwd,
        prompt: 'hello',
        onText: (text) => {
          chunks.push(text);
        },
      }),
    ).toMatchObject({ status: 'completed', text: 'hello' });
    expect(chunks).toEqual(['hello']);
  });
  it('supports saved CJK instructions and prompt within the UTF-8 byte limit', async () => {
    const test = await setup();
    expect(await test.run({ cwd: test.cwd, prompt: '字'.repeat(16000) })).toMatchObject({
      status: 'completed',
    });
  });
  it('awaits downstream text delivery and fails if durable delivery rejects', async () => {
    const test = await setup();
    await expect(
      test.run({
        cwd: test.cwd,
        prompt: 'hello',
        onText: async () => {
          throw new Error('private storage detail');
        },
      }),
    ).rejects.toThrow('Codex runtime protocol failure');
  });
  it('rejects an oversized prompt without launching a runtime', async () => {
    const test = await setup();
    await expect(test.run({ cwd: test.cwd, prompt: 'x'.repeat(64 * 1024 + 1) })).rejects.toThrow(
      'Codex runtime setup failure',
    );
    await expect(test.trace()).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
