import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ownedUnitName, SystemdUnits } from '../../packages/supervisor/src/index.js';

if (process.argv.length !== 3 || process.argv[2] !== '--run') {
  process.stderr.write('Usage: node --import tsx tests/spikes/systemd-lifecycle.mjs --run\n');
  process.exit(2);
}
const execute = promisify(execFile);
const runId = randomUUID(),
  incarnationId = randomUUID();
let root,
  spec,
  stage = 'setup';
const systemctl = (...args) =>
  execute('systemctl', ['--user', ...args], { timeout: 10000, maxBuffer: 32768 });
const wait = async (predicate) => {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error('deadline');
};
try {
  root = await mkdtemp(join(tmpdir(), 'aiws-systemd-proof-'));
  const directory = join(root, incarnationId);
  await mkdir(directory, { mode: 0o700 });
  const entry = join(root, 'fixture.mjs');
  await writeFile(
    entry,
    `import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
writeFileSync(join(process.argv[3],'child.pid'),String(child.pid));
setInterval(()=>{},1000);
`,
    { mode: 0o600 },
  );
  const options = {
    node: process.execPath,
    loader: fileURLToPath(import.meta.resolve('tsx')),
    entry,
  };
  const manager = new SystemdUnits(options);
  spec = { runId, incarnationId, unitName: ownedUnitName(runId, incarnationId), directory };
  stage = 'start-and-owned-identity';
  await manager.start(spec);
  let first;
  await wait(async () => {
    first = await manager.inspect(spec);
    return first?.active;
  });
  const fromNewController = await new SystemdUnits(options).inspect(spec);
  assert.deepEqual(first, fromNewController);
  let childPid;
  await wait(async () => {
    try {
      childPid = Number(await readFile(join(directory, 'child.pid'), 'utf8'));
      return childPid > 0;
    } catch {
      return false;
    }
  });
  stage = 'main-death-cgroup-cleanup';
  await systemctl('kill', '--kill-whom=main', '--signal=SIGKILL', spec.unitName);
  await wait(async () => {
    try {
      const status = await readFile(`/proc/${childPid}/stat`, 'utf8');
      return /\) Z /.test(status);
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      throw error;
    }
  });
  const stopped = await manager.inspect(spec);
  assert.ok(!stopped?.active);
  stage = 'missing-owned-unit';
  const missing = { ...spec, runId: randomUUID(), incarnationId: randomUUID() };
  missing.unitName = ownedUnitName(missing.runId, missing.incarnationId);
  assert.equal(await manager.inspect(missing), null);
  process.stdout.write(
    `${JSON.stringify({
      result: 'passed',
      ownedIdentity: true,
      newControllerReconnect: true,
      orphanChildKilled: true,
      missingUnitDetected: true,
    })}\n`,
  );
} catch {
  process.stderr.write(`${JSON.stringify({ result: 'failed', stage })}\n`);
  process.exitCode = 1;
} finally {
  if (spec) {
    await systemctl('stop', spec.unitName).catch(() => {});
    await systemctl('reset-failed', spec.unitName).catch(() => {});
  }
  if (root) await rm(root, { recursive: true, force: true });
}
