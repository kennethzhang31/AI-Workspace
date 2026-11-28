import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

if (process.argv.length !== 3 || process.argv[2] !== '--run') {
  process.stderr.write(
    'Usage: node tests/spikes/managed-codex.mjs --run (uses one personal Codex turn).\n',
  );
  process.exit(2);
}

process.umask(0o077);
const execute = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const loader = fileURLToPath(import.meta.resolve('tsx'));
const Database = createRequire(join(root, 'packages/runner/package.json'))('better-sqlite3');
const identity = randomUUID();
const engineUnit = `ai-workspace-smoke-engine-${identity}.service`;
const supervisorUnit = `ai-workspace-smoke-supervisor-${identity}.service`;
const units = [];
let directory,
  runnerUnit,
  state,
  smokeRunId,
  stage = 'setup';
const command = async (binary, args) => {
  const result = await execute(binary, args, { timeout: 15000, maxBuffer: 256 * 1024 });
  return result.stdout;
};
const systemctl = (...args) => command('systemctl', ['--user', ...args]);
const wait = async (predicate, duration = 20000) => {
  const end = Date.now() + duration;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error('deadline');
};
async function start(unit, entry, envFile) {
  await command('systemd-run', [
    '--user',
    '--quiet',
    '--expand-environment=no',
    `--unit=${unit}`,
    '--property=Type=exec',
    '--property=Restart=no',
    '--property=RemainAfterExit=yes',
    '--property=KillMode=control-group',
    '--property=TimeoutStopSec=5',
    '--property=StandardOutput=null',
    '--property=StandardError=null',
    '--property=UnsetEnvironment=AI_WORKSPACE_CHAT_BASE_URL AI_WORKSPACE_CHAT_API_KEY AI_WORKSPACE_CHAT_MODELS',
    `--property=EnvironmentFile=${envFile}`,
    `--working-directory=${root}`,
    '--',
    process.execPath,
    '--import',
    loader,
    join(root, entry),
  ]);
  units.push(unit);
}
try {
  directory = await mkdtemp(join(tmpdir(), 'aiws-managed-live-'));
  const runnerDirectory = join(directory, 'runners');
  await mkdir(runnerDirectory, { mode: 0o700 });
  const socket = createServer();
  await new Promise((accept, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', accept);
  });
  const port = socket.address().port;
  await new Promise((accept) => socket.close(accept));
  const base = `http://127.0.0.1:${port}`;
  const envFile = join(directory, 'service.env');
  const token = randomBytes(32).toString('hex');
  await writeFile(
    envFile,
    [
      `PORT=${port}`,
      `AI_WORKSPACE_ORIGIN=${base}`,
      `AI_WORKSPACE_ENGINE_URL=${base}`,
      `AI_WORKSPACE_DB=${join(directory, 'workspace.sqlite')}`,
      `AI_WORKSPACE_RUNNER_DIRECTORY=${runnerDirectory}`,
      `AI_WORKSPACE_SUPERVISOR_TOKEN=${token}`,
      `PATH=${dirname(process.execPath)}:${process.env.HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    ].join('\n'),
    { mode: 0o600 },
  );
  const request = async (path, body) => {
    const response = await fetch(`${base}/api/v1/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    assert.ok(response.ok);
    return response.json();
  };
  state = () => request('state');
  stage = 'services';
  await start(engineUnit, 'packages/engine/src/main.ts', envFile);
  stage = 'engine-health';
  await wait(async () => {
    try {
      await state();
      return true;
    } catch {
      return false;
    }
  });
  stage = 'supervisor-start';
  await start(supervisorUnit, 'packages/supervisor/src/main.ts', envFile);
  const project = await request('projects', { name: 'Disposable managed runtime qualification' });
  const session = await request('sessions', { projectId: project.id, title: 'One real text turn' });
  stage = 'dispatch';
  const run = await request('managed-runs', {
    sessionId: session.id,
    prompt:
      'Do not use tools. Write 200 words about why a local application should preserve unfinished work across restarts. Begin with AI_WORKSPACE_MANAGED_OK.',
  });
  smokeRunId = run.id;
  let observed;
  await wait(async () => {
    observed = await state();
    const attempt = observed.runs.find((value) => value.id === run.id);
    return attempt?.status === 'running';
  });
  const attempt = observed.runs.find((value) => value.id === run.id);
  runnerUnit = `ai-workspace-runner-${run.id}-${attempt.incarnationId}.service`;
  const invocation = (
    await systemctl('show', runnerUnit, '--property=InvocationID', '--value')
  ).trim();
  assert.match(invocation, /^[a-f0-9]{32}$/);
  stage = 'independent-lifetime';
  // Retain only the disposable control-service definitions while their mains are down.
  // Runner services use RemainAfterExit=no so their children die with their host.
  await systemctl('kill', '--kill-whom=main', '--signal=SIGTERM', supervisorUnit);
  await systemctl('kill', '--kill-whom=main', '--signal=SIGTERM', engineUnit);
  await wait(async () =>
    (await systemctl('show', engineUnit, supervisorUnit, '--property=SubState', '--value'))
      .trim()
      .split(/\s+/)
      .every((value) => value === 'exited'),
  );
  assert.equal(
    (await systemctl('show', runnerUnit, '--property=InvocationID', '--value')).trim(),
    invocation,
  );
  assert.equal(
    (await systemctl('show', runnerUnit, '--property=SubState', '--value')).trim(),
    'running',
  );
  stage = 'offline-spool';
  await wait(async () => {
    let outbox;
    try {
      outbox = new Database(join(runnerDirectory, attempt.incarnationId, 'outbox.sqlite'), {
        readonly: true,
        fileMustExist: true,
        timeout: 0,
      });
      return outbox.prepare('SELECT count(*) AS n FROM runner_messages').get().n > 0;
    } catch {
      return false;
    } finally {
      outbox?.close();
    }
  }, 100000);
  assert.equal(
    (await systemctl('show', runnerUnit, '--property=SubState', '--value')).trim(),
    'running',
  );
  stage = 'engine-restart';
  await systemctl('restart', engineUnit);
  await wait(async () => {
    try {
      await state();
      return true;
    } catch {
      return false;
    }
  });
  await systemctl('restart', supervisorUnit);
  stage = 'terminal-output';
  await wait(async () => {
    observed = await state();
    const attempt = observed.runs.find((value) => value.id === run.id);
    if (attempt?.status === 'failed') throw new Error('runtime-failed');
    return attempt?.status === 'completed';
  }, 100000);
  const text = observed.activity
    .filter((event) => event.runId === run.id && event.type === 'runner.progress')
    .map((event) => event.data.data.text)
    .join('');
  assert.ok(text.includes('AI_WORKSPACE_MANAGED_OK'));
  assert.ok(!JSON.stringify(observed).includes(token));
  const descriptor = JSON.parse(
    await readFile(join(runnerDirectory, attempt.incarnationId, 'credential.json'), 'utf8'),
  );
  assert.ok(!JSON.stringify(observed).includes(descriptor.token));
  assert.deepEqual(await readdir(join(runnerDirectory, attempt.incarnationId, 'scratch')), []);
  stage = 'secret-argv';
  const serviceCommand = await systemctl(
    'show',
    engineUnit,
    supervisorUnit,
    '--property=ExecStart',
  );
  assert.ok(!serviceCommand.includes(token) && !serviceCommand.includes(descriptor.token));
  process.stdout.write(
    `${JSON.stringify({
      runtime: 'codex',
      version: '0.164.0',
      result: 'passed',
      managedDispatch: true,
      engineAndSupervisorRestart: true,
      offlineOutput: true,
      secretFreeArgv: true,
      scratchUnchanged: true,
      turns: 1,
    })}\n`,
  );
} catch {
  if (state && smokeRunId) {
    await systemctl('restart', engineUnit).catch(() => {});
    try {
      let snapshot;
      await wait(async () => {
        try {
          snapshot = await state();
          return true;
        } catch {
          return false;
        }
      }, 3000);
      const run = snapshot.runs.find((value) => value.id === smokeRunId);
      const events = snapshot.activity.filter((event) => event.runId === smokeRunId);
      process.stderr.write(
        `${JSON.stringify({
          diagnostic: {
            status: run?.status,
            eventTypes: events.map((event) => event.type),
            failureReasons: events
              .filter((event) => event.type === 'runner.failed')
              .map((event) => event.data.data.reason),
          },
        })}\n`,
      );
    } catch {
      /* Never print raw service or runtime diagnostics. */
    }
  }
  process.stderr.write(`${JSON.stringify({ runtime: 'codex', result: 'failed', stage })}\n`);
  process.exitCode = 1;
} finally {
  if (runnerUnit) units.push(runnerUnit);
  for (const unit of units.reverse()) {
    await systemctl('stop', unit).catch(() => {});
    await systemctl('reset-failed', unit).catch(() => {});
  }
  if (directory) await rm(directory, { recursive: true, force: true });
}
