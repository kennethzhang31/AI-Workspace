import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createClaudeLiveAgent,
  createCodexLiveAgent,
  gateClaudeSkill,
  type LiveTurnOptions,
  type LiveTurnResult,
  requireCodexSkill,
  SkillRefusedError,
} from '../src/index.js';

const fake = new URL('./fake-codex-live.mjs', import.meta.url).pathname;

interface Logged {
  method?: string;
  params?: Record<string, unknown>;
}

describe('picked skills on Codex', () => {
  let directory: string;
  let skillPath: string;
  let turns = 0;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-skill-codex-'));
    skillPath = join(directory, '.agents', 'skills', 'deploy', 'SKILL.md');
    await mkdir(join(directory, '.agents', 'skills', 'deploy'), { recursive: true });
    await writeFile(skillPath, '---\nname: deploy\ndescription: Deploys.\n---\n');
  });
  afterEach(async () => {
    delete process.env.FAKE_CODEX_LOG;
    delete process.env.FAKE_CODEX_SKILLS;
    await rm(directory, { recursive: true, force: true });
  });

  async function run(skill: LiveTurnOptions['skill'], listed: unknown[] | null) {
    const logFile = join(directory, `log-${++turns}.jsonl`);
    process.env.FAKE_CODEX_LOG = logFile;
    if (listed) process.env.FAKE_CODEX_SKILLS = JSON.stringify(listed);
    else delete process.env.FAKE_CODEX_SKILLS;
    const agent = createCodexLiveAgent(fake);
    const options: LiveTurnOptions = {
      cwd: directory,
      text: 'Ship it',
      permission: 'ask',
      threadId: null,
      instructions: '',
      signal: new AbortController().signal,
      handlers: {
        thread: () => {},
        item: () => {},
        delta: () => {},
        approval: async () => 'deny',
      },
      skill,
    };
    const result: LiveTurnResult = await agent.turn(options);
    await agent.close();
    const log: Logged[] = (await readFile(logFile, 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Logged);
    return { result, log, methods: log.map((message) => message.method).filter(Boolean) };
  }
  const entry = (overrides: Record<string, unknown> = {}) => ({
    name: 'deploy',
    description: 'Deploys.',
    path: skillPath,
    scope: 'repo',
    enabled: true,
    pluginId: null,
    ...overrides,
  });
  const skill = () => ({ name: 'deploy', path: skillPath });

  it('sends no extra calls and the same input when no skill is picked', async () => {
    const { result, methods, log } = await run(null, null);
    expect(methods).not.toContain('skills/list');
    const start = log.find((message) => message.method === 'turn/start');
    expect(start?.params?.input).toEqual([{ type: 'text', text: 'Ship it', text_elements: [] }]);
    expect(result.status).not.toBe('failed');
  });

  it('starts a picked skill with its listed path, after a successful listing', async () => {
    const { methods, log } = await run(skill(), [entry()]);
    expect(methods.indexOf('skills/list')).toBeLessThan(methods.indexOf('turn/start'));
    const listing = log.find((message) => message.method === 'skills/list');
    expect(listing?.params).toEqual({ cwds: [directory], forceReload: true });
    const start = log.find((message) => message.method === 'turn/start');
    expect(start?.params?.input).toEqual([
      { type: 'text', text: 'Ship it', text_elements: [] },
      { type: 'skill', name: 'deploy', path: skillPath },
    ]);
  });

  it('accepts a listed path that is the same file through a symlink', async () => {
    const link = join(directory, 'linked-deploy');
    await symlink(join(directory, '.agents', 'skills', 'deploy'), link);
    const { methods } = await run({ name: 'deploy', path: join(link, 'SKILL.md') }, [entry()]);
    expect(methods).toContain('turn/start');
  });

  it.each([
    ['a same-named skill at another path', entry({ path: '/elsewhere/deploy/SKILL.md' })],
    ['no listed skill at all', null],
    ['a disabled skill', entry({ enabled: false })],
    ['a plugin skill', entry({ pluginId: 'tools@market' })],
    ['a different name at the same path', entry({ name: 'release' })],
  ])('refuses %s without starting a thread or turn', async (_, listed) => {
    const { result, methods } = await run(skill(), listed ? [listed] : []);
    expect(result.status).toBe('refused');
    expect(result.error).toMatch(/deploy/);
    expect(result.error).toMatch(/Nothing was sent/);
    expect(methods).toContain('skills/list');
    expect(methods).not.toContain('thread/start');
    expect(methods).not.toContain('turn/start');
  });
});

describe('the Codex gate', () => {
  it('a stop during the listing returns at once, and is not reported as a refusal', async () => {
    const controller = new AbortController();
    const connection = { request: () => new Promise<Record<string, unknown>>(() => {}) };
    const pending = requireCodexSkill(
      connection,
      '/tmp',
      { name: 'deploy', path: '/x/SKILL.md' },
      controller.signal,
      60_000,
    );
    controller.abort();
    const error = await pending.catch((failure: unknown) => failure);
    expect(error).not.toBeInstanceOf(SkillRefusedError);
  });

  it('names a plugin skill as a plugin, not as switched off', async () => {
    const connection = {
      request: async () => ({
        data: [
          {
            cwd: '/tmp',
            errors: [],
            skills: [
              { name: 'deploy', path: '/x/SKILL.md', enabled: true, pluginId: 'tools@market' },
            ],
          },
        ],
      }),
    };
    const error = await requireCodexSkill(connection, '/tmp', {
      name: 'deploy',
      path: '/x/SKILL.md',
    }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(SkillRefusedError);
    expect((error as Error).message).toMatch(/from a plugin/);
    expect((error as Error).message).not.toMatch(/turned off/);
  });

  it('refuses when Codex never answers skills/list, in time, naming the skill', async () => {
    const connection = { request: () => new Promise<Record<string, unknown>>(() => {}) };
    const started = Date.now();
    await expect(
      requireCodexSkill(connection, '/tmp', { name: 'deploy', path: '/x/SKILL.md' }, undefined, 20),
    ).rejects.toThrow(SkillRefusedError);
    await expect(
      requireCodexSkill(connection, '/tmp', { name: 'deploy', path: '/x/SKILL.md' }, undefined, 20),
    ).rejects.toThrow(/deploy/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('picked skills on Claude', () => {
  it('reports a missing skill with a reason that names it', async () => {
    const reason = await gateClaudeSkill(
      { supportedCommands: async () => [{ name: 'other' }] },
      'deploy',
    );
    expect(reason).toMatch(/deploy/);
    expect(reason).toMatch(/Nothing was sent/);
  });

  it('refuses a built-in command that has the same name as the picked skill', async () => {
    const reason = await gateClaudeSkill(
      { supportedCommands: async () => [{ name: 'clear', builtin: true }] },
      'clear',
    );
    expect(reason).toMatch(/built-in/);
    expect(reason).toMatch(/Nothing was sent/);
  });

  it('refuses when a built-in row shares the name with an unmarked row, which Claude Code runs', async () => {
    const reason = await gateClaudeSkill(
      { supportedCommands: async () => [{ name: 'clear' }, { name: 'clear', builtin: true }] },
      'clear',
    );
    expect(reason).toMatch(/built-in/);
    expect(reason).toMatch(/Nothing was sent/);
  });

  it('passes a user skill that shadows a built-in, and refuses two skills with one name', async () => {
    // A shadowing user skill is listed without `builtin`; the built-in is then not listed at all.
    expect(
      await gateClaudeSkill(
        { supportedCommands: async () => [{ name: 'clear', description: 'Mine' }] },
        'clear',
      ),
    ).toBeNull();
    const twice = await gateClaudeSkill(
      { supportedCommands: async () => [{ name: 'plain' }, { name: 'plain' }] },
      'plain',
    );
    expect(twice).toMatch(/2 skills named plain/);
  });

  it('refuses a skill removed between the scan and the gate', async () => {
    const reason = await gateClaudeSkill({ supportedCommands: async () => [] }, 'deploy');
    expect(reason).toMatch(/does not offer the skill deploy/);
  });

  it('a turn stopped during the Claude gate is interrupted, not refused, and sends nothing', async () => {
    const sent: SDKUserMessage[] = [];
    const agent = createClaudeLiveAgent({
      executable: '/bin/true',
      query: ((params: { prompt: AsyncIterable<SDKUserMessage> }) => {
        void (async () => {
          for await (const message of params.prompt) sent.push(message);
        })();
        return {
          supportedCommands: () => new Promise(() => {}),
          async *[Symbol.asyncIterator]() {},
        };
      }) as unknown as typeof query,
    });
    const controller = new AbortController();
    const pending = agent.turn({
      cwd: tmpdir(),
      text: 'Ship it',
      permission: 'ask',
      threadId: null,
      instructions: '',
      signal: controller.signal,
      skill: { name: 'deploy', path: '/x/SKILL.md' },
      handlers: { thread: () => {}, item: () => {}, delta: () => {}, approval: async () => 'deny' },
    });
    setTimeout(() => controller.abort(), 20);
    const result = await pending;
    await agent.close();
    expect(result.status).toBe('interrupted');
    expect(sent).toHaveLength(0);
  });

  it('a stop during the gate returns at once, without waiting for Claude Code', async () => {
    const controller = new AbortController();
    const hangs = { supportedCommands: () => new Promise<{ name: string }[]>(() => {}) };
    const pending = gateClaudeSkill(hangs, 'deploy', 60_000, controller.signal);
    controller.abort();
    expect(await pending).toMatch(/Could not confirm the skill deploy/);
  });

  it('passes when the exact name is offered, and does not hang when Claude never answers', async () => {
    expect(
      await gateClaudeSkill({ supportedCommands: async () => [{ name: 'deploy' }] }, 'deploy'),
    ).toBeNull();
    const never = await gateClaudeSkill(
      { supportedCommands: () => new Promise<{ name: string }[]>(() => {}) },
      'deploy',
      20,
    );
    expect(never).toMatch(/did not list its skills in time/);
    expect(never).toMatch(/deploy/);
  });

  /** A stand-in for the SDK query: records what the prompt yields, then ends on its result. */
  type Listed = string | { name: string; builtin?: boolean };
  function fakeQuery(
    commands: Listed[],
    sent: SDKUserMessage[],
    calls: { listed: number; usage?: unknown },
  ) {
    return ((params: {
      prompt: AsyncIterable<SDKUserMessage>;
      options: { abortController: AbortController };
    }) => {
      void (async () => {
        for await (const message of params.prompt) sent.push(message);
      })();
      return {
        supportedCommands: async () => {
          calls.listed++;
          return commands.map((entry) =>
            typeof entry === 'string'
              ? { name: entry, description: '', argumentHint: '' }
              : { description: '', argumentHint: '', ...entry },
          );
        },
        async *[Symbol.asyncIterator]() {
          for (
            let i = 0;
            i < 400 && sent.length === 0 && !params.options.abortController.signal.aborted;
            i++
          )
            await new Promise((resolve) => setTimeout(resolve, 5));
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            errors: [],
            usage: calls.usage,
          };
        },
      };
    }) as unknown as typeof query;
  }

  async function turn(skill: LiveTurnOptions['skill'], commands: Listed[], usage?: unknown) {
    const sent: SDKUserMessage[] = [];
    const calls: { listed: number; usage?: unknown } = { listed: 0, usage };
    const agent = createClaudeLiveAgent({
      executable: '/bin/true',
      query: fakeQuery(commands, sent, calls),
    });
    const result = await agent.turn({
      cwd: tmpdir(),
      text: 'Ship it',
      permission: 'ask',
      threadId: null,
      instructions: '',
      signal: new AbortController().signal,
      skill,
      handlers: {
        thread: () => {},
        item: () => {},
        delta: () => {},
        approval: async () => 'deny',
      },
    });
    await agent.close();
    return { result, sent, calls };
  }

  it('refuses a skill Claude does not offer: no prompt is yielded', async () => {
    const { result, sent } = await turn({ name: 'deploy', path: '/x/SKILL.md' }, ['other']);
    expect(result.status).toBe('refused');
    expect(result.error).toMatch(/deploy/);
    expect(sent).toHaveLength(0);
  });

  it('refuses a built-in command of the same name, and sends nothing', async () => {
    const { result, sent } = await turn({ name: 'clear', path: '/x/SKILL.md' }, [
      { name: 'clear', builtin: true },
    ]);
    expect(result.status).toBe('refused');
    expect(result.error).toMatch(/built-in/);
    expect(sent).toHaveLength(0);
  });

  it('leads the prompt with the command and sends it only after the gate passes', async () => {
    const { result, sent, calls } = await turn({ name: 'deploy', path: '/x/SKILL.md' }, ['deploy']);
    expect(calls.listed).toBe(1);
    expect(result.status).toBe('completed');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.content).toBe('/deploy Ship it');
  });

  it('reports the result message usage as this turn, and none when the SDK sent none', async () => {
    const withUsage = await turn(null, [], {
      input_tokens: 12,
      output_tokens: 34,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 6,
    });
    expect(withUsage.result.usage).toEqual({
      scope: 'turn',
      input: 12,
      output: 34,
      cacheRead: 5,
      cacheWrite: 6,
    });
    expect((await turn(null, [])).result).not.toHaveProperty('usage');
  });

  it('sends no skill call and yields the plain text when no skill is picked', async () => {
    const { result, sent, calls } = await turn(null, []);
    expect(calls.listed).toBe(0);
    expect(result.status).toBe('completed');
    expect(sent[0]?.message.content).toBe('Ship it');
  });
});
