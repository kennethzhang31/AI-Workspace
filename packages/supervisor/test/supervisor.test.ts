import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ManagedJob, ownedUnitName, Supervisor, type UnitManager } from '../src/index.js';
import { SystemdUnits, type UnitSpec } from '../src/systemd.js';

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
const token = 'a'.repeat(64);
const runnerToken = `aw_runner_${'b'.repeat(64)}`;
const invocationId = 'c'.repeat(32);
function job(): ManagedJob {
  const runId = randomUUID(),
    incarnationId = randomUUID();
  return {
    runId,
    incarnationId,
    unitName: ownedUnitName(runId, incarnationId),
    status: 'created',
    invocationId: null,
    prompt: 'Hello',
    instructions: 'Be concise',
    runtime: 'codex',
    projectId: randomUUID(),
    mode: 'text-only',
    directory: null,
    rootDev: null,
    rootIno: null,
  };
}
async function harness() {
  const directory = await mkdtemp(join(tmpdir(), 'aiws-supervisor-'));
  directories.push(directory);
  const value = job();
  let jobs = [value];
  let active = true;
  let responseLost = false;
  let inspectError = false;
  let offline = false;
  const calls: { path: string; body: unknown }[] = [];
  const starts: UnitSpec[] = [];
  const units: UnitManager = {
    async start(spec) {
      starts.push(spec);
    },
    async inspect() {
      if (inspectError) throw new Error('bus unavailable');
      return { active, invocationId };
    },
  };
  const supervisor = new Supervisor({
    engineUrl: 'http://127.0.0.1:3001',
    token,
    dataDirectory: directory,
    units,
    fetch: async (input, options) => {
      if (offline) throw new Error('offline');
      const path = new URL(String(input)).pathname;
      expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${token}`);
      expect(new Headers(options?.headers).get('origin')).toBeNull();
      const body = options?.body ? JSON.parse(String(options.body)) : undefined;
      calls.push({ path, body });
      if (path.endsWith('/jobs')) return Response.json({ jobs });
      if (path.endsWith('/register')) {
        jobs = [{ ...value, status: 'running', invocationId }];
        if (responseLost) throw new Error('lost token response');
        return Response.json({
          token: runnerToken,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        });
      }
      if (path.endsWith('/lost')) {
        const current = jobs[0];
        if (current?.invocationId) expect(body.invocationId).toBe(current.invocationId);
        jobs = [];
      }
      return Response.json({ ok: true });
    },
  });
  return {
    directory,
    value,
    supervisor,
    starts,
    calls,
    running: () => {
      jobs = [{ ...value, status: 'running', invocationId }];
    },
    cancelling: () => {
      jobs = [{ ...value, status: 'cancelPending', invocationId }];
    },
    stop: () => {
      active = false;
    },
    loseResponse: () => {
      responseLost = true;
    },
    busFailure: () => {
      inspectError = true;
    },
    offline: () => {
      offline = true;
    },
    resetCreated: () => {
      jobs = [value];
    },
  };
}

describe('reconcile', () => {
  it('starts an OpenCode live job beside a Codex one, and skips an invalid job', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aiws-supervisor-'));
    directories.push(directory);
    const codex = job();
    const runId = randomUUID();
    const incarnationId = randomUUID();
    const live = {
      kind: 'live',
      runId,
      incarnationId,
      unitName: ownedUnitName(runId, incarnationId),
      status: 'created',
      invocationId: null,
      runtime: 'opencode',
      projectId: randomUUID(),
      cwd: '/work',
    };
    const invalid = { ...live, runId: randomUUID(), runtime: 'other' };
    const starts: UnitSpec[] = [];
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const supervisor = new Supervisor({
      engineUrl: 'http://127.0.0.1:3001',
      token,
      dataDirectory: directory,
      units: {
        async start(spec) {
          starts.push(spec);
        },
        async inspect() {
          return { active: true, invocationId };
        },
      },
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/jobs')) return Response.json({ jobs: [invalid, live, codex] });
        if (path.endsWith('/register'))
          return Response.json({
            token: runnerToken,
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          });
        return Response.json({ ok: true });
      },
    });
    await supervisor.reconcile();
    quiet.mockRestore();
    expect(starts.map((spec) => spec.runId).sort()).toEqual([codex.runId, runId].sort());
    const task = JSON.parse(await readFile(join(directory, incarnationId, 'task.json'), 'utf8'));
    expect(task).toMatchObject({ kind: 'live', runtime: 'opencode', cwd: '/work' });
  });
});

describe('independent managed dispatch', () => {
  it('verifies the unit before provisioning and stores credentials only in a private file', async () => {
    const h = await harness();
    await h.supervisor.reconcile();
    expect(h.starts).toHaveLength(1);
    const directory = join(h.directory, h.value.incarnationId);
    expect(JSON.parse(await readFile(join(directory, 'task.json'), 'utf8'))).toEqual({
      runId: h.value.runId,
      incarnationId: h.value.incarnationId,
      prompt: 'Hello',
      instructions: 'Be concise',
      engineUrl: 'http://127.0.0.1:3001',
      runtime: 'codex',
      projectId: h.value.projectId,
      mode: 'text-only',
      directory: null,
      rootDev: null,
      rootIno: null,
    });
    expect(JSON.parse(await readFile(join(directory, 'credential.json'), 'utf8'))).toMatchObject({
      token: runnerToken,
      invocationId,
    });
    expect(JSON.stringify(h.starts)).not.toContain(runnerToken);
    expect(h.calls.find((call) => call.path.endsWith('/register'))?.body).toEqual({
      incarnationId: h.value.incarnationId,
      unitName: h.value.unitName,
      invocationId,
    });
    await h.supervisor.reconcile();
    expect(h.starts).toHaveLength(1);
    expect(h.calls.filter((call) => call.path.endsWith('/register'))).toHaveLength(1);
  });

  it('does not retry an uncertain credential grant, including after a stale created read', async () => {
    const h = await harness();
    h.loseResponse();
    await h.supervisor.reconcile();
    expect(h.calls.at(-1)?.body).toMatchObject({ reason: 'dispatchUncertain' });
    h.resetCreated();
    await h.supervisor.reconcile();
    expect(h.starts).toHaveLength(1);
    expect(h.calls.filter((call) => call.path.endsWith('/register'))).toHaveLength(1);
  });

  it('signals cancellation without stopping or restarting the owned process', async () => {
    const h = await harness();
    await h.supervisor.reconcile();
    h.cancelling();
    await h.supervisor.reconcile();
    const stop = join(h.directory, h.value.incarnationId, 'stop.json');
    expect(JSON.parse(await readFile(stop, 'utf8'))).toEqual({});
    await h.supervisor.reconcile();
    expect(h.starts).toHaveLength(1);
    expect(h.calls.some((call) => call.path.endsWith('/lost'))).toBe(false);
  });

  it('records runner loss without replay and does not equate a bus outage with runner loss', async () => {
    const h = await harness();
    await h.supervisor.reconcile();
    h.stop();
    await h.supervisor.reconcile();
    expect(h.calls.at(-1)?.body).toMatchObject({ invocationId, reason: 'runnerLost' });
    expect(h.starts).toHaveLength(1);
    const bus = await harness();
    await bus.supervisor.reconcile();
    bus.busFailure();
    await expect(bus.supervisor.reconcile()).rejects.toThrow();
    expect(bus.calls.some((call) => call.path.endsWith('/lost'))).toBe(false);
  });

  it('leaves runners untouched while the engine is offline', async () => {
    const h = await harness();
    await h.supervisor.reconcile();
    h.offline();
    await expect(h.supervisor.reconcile()).rejects.toThrow('Supervisor operation unavailable');
    expect(h.starts).toHaveLength(1);
  });

  it('rejects permissive directories and descriptor symlinks before starting', async () => {
    const h = await harness();
    await chmod(h.directory, 0o755);
    await expect(h.supervisor.reconcile()).rejects.toThrow();
    expect(h.starts).toHaveLength(0);
    await chmod(h.directory, 0o700);
    const target = join(h.directory, 'target');
    await writeFile(target, '{}', { mode: 0o600 });
    const child = join(h.directory, h.value.incarnationId);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(child, { mode: 0o700 });
    await symlink(target, join(child, 'dispatch.json'));
    await expect(h.supervisor.reconcile()).rejects.toThrow();
    expect(h.starts).toHaveLength(0);
  });
});

describe('systemd ownership boundary', () => {
  const options = { node: '/usr/bin/node', loader: '/app/tsx.mjs', entry: '/app/host-main.ts' };
  function output(spec: UnitSpec, changes: Record<string, string | undefined> = {}) {
    return Object.entries({
      Id: spec.unitName,
      LoadState: 'loaded',
      Description: `AI Workspace runner ${spec.runId} ${spec.incarnationId}`,
      ExecStart: `{ path=/usr/bin/node ; argv[]=/usr/bin/node --import /app/tsx.mjs /app/host-main.ts --directory ${spec.directory} ; ignore_errors=no ; pid=1 ; code=(null) ; status=0/0 }`,
      InvocationID: invocationId,
      ActiveState: 'active',
      SubState: 'running',
      MainPID: '42',
      Transient: 'yes',
      Restart: 'no',
      KillMode: 'control-group',
      ...changes,
    })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');
  }
  it('launches a fixed service independent of the caller and verifies the invocation', async () => {
    const value = job();
    const spec = { ...value, directory: '/app/runners/instance' };
    const calls: { command: string; args: string[] }[] = [];
    const units = new SystemdUnits({
      ...options,
      execute: async (command, args) => {
        calls.push({ command, args });
        return command === 'systemctl' ? output(spec) : '';
      },
    });
    await units.start(spec);
    expect(calls[0]?.args).toContain('--property=Type=exec');
    expect(calls[0]?.args).toContain('--property=KillMode=control-group');
    expect(calls[0]?.args).toContain('--property=RemainAfterExit=no');
    expect(calls[0]?.args).not.toContain('--scope');
    expect(calls[0]?.args).not.toContain('--pipe');
    expect(calls[0]?.args).not.toContain('--pty');
    expect(JSON.stringify(calls)).not.toContain(token);
    expect(await units.inspect(spec)).toEqual({ active: true, invocationId });
  });
  it.each([
    { Description: 'other service' },
    { ExecStart: '{ path=/bin/sh ; argv[]=/bin/sh ; ignore_errors=no ; }' },
    { Transient: 'no' },
    { InvocationID: '' },
    { Restart: 'always' },
    { KillMode: 'process' },
  ])('rejects spoofed owned-unit metadata %j', async (changes) => {
    const spec = { ...job(), directory: '/app/runners/instance' };
    const units = new SystemdUnits({ ...options, execute: async () => output(spec, changes) });
    await expect(units.inspect(spec)).rejects.toThrow('Supervisor operation unavailable');
  });
  it('rejects arbitrary unit names and ambiguous command paths before issuing a command', async () => {
    let calls = 0;
    const units = new SystemdUnits({
      ...options,
      execute: async () => {
        calls++;
        return '';
      },
    });
    await expect(
      units.start({ ...job(), unitName: 'ssh.service', directory: '/app/runners/instance' }),
    ).rejects.toThrow();
    expect(calls).toBe(0);
    expect(() => new SystemdUnits({ ...options, node: '/app/$(evil)' })).toThrow();
  });
  it('distinguishes an absent service from an exited owned invocation', async () => {
    const spec = { ...job(), directory: '/app/runners/instance' };
    const absent = new SystemdUnits({
      ...options,
      execute: async () => `Id=${spec.unitName}\nLoadState=not-found`,
    });
    expect(await absent.inspect(spec)).toBeNull();
    const exited = new SystemdUnits({
      ...options,
      execute: async () => output(spec, { SubState: 'exited', MainPID: '0' }),
    });
    expect(await exited.inspect(spec)).toEqual({ active: false, invocationId });
  });
  it('accepts structured absent-unit stdout on a failed command but rejects bus failures and wrong identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aiws-systemctl-'));
    directories.push(root);
    const executable = join(root, 'systemctl');
    vi.stubEnv('PATH', `${root}:${process.env.PATH ?? ''}`);
    const spec = { ...job(), directory: '/app/runners/instance' };
    const units = new SystemdUnits(options);
    const failedCommand = async (stdout: string) => {
      await writeFile(
        executable,
        `#!${process.execPath}\nrequire('node:fs').writeSync(1, ${JSON.stringify(stdout)}); process.exit(4);\n`,
        { mode: 0o700 },
      );
    };
    await failedCommand(`Id=${spec.unitName}\nLoadState=not-found\n`);
    expect(await units.inspect(spec)).toBeNull();
    await failedCommand('Id=unrelated.service\nLoadState=not-found\n');
    await expect(units.inspect(spec)).rejects.toThrow('Supervisor operation unavailable');
    await failedCommand('Failed to connect to bus: private diagnostic\n');
    await expect(units.inspect(spec)).rejects.toThrow('Supervisor operation unavailable');
  });
});
