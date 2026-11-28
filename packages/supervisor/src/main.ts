import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Supervisor, SystemdUnits } from './index.js';

process.umask(0o077);
const engineUrl = process.env.AI_WORKSPACE_ENGINE_URL ?? 'http://127.0.0.1:3001';
const token = process.env.AI_WORKSPACE_SUPERVISOR_TOKEN ?? '';
const dataDirectory = process.env.AI_WORKSPACE_RUNNER_DIRECTORY ?? '';
const entry = fileURLToPath(new URL('../../runner/src/host-main.ts', import.meta.url));
const supervisor = new Supervisor({
  engineUrl,
  token,
  dataDirectory: resolve(dataDirectory),
  units: new SystemdUnits({
    node: process.execPath,
    loader: fileURLToPath(import.meta.resolve('tsx')),
    entry,
  }),
});
if (!dataDirectory) throw new Error('AI_WORKSPACE_RUNNER_DIRECTORY is required');
let stopped = false;
let reported = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    stopped = true;
  });
while (!stopped) {
  try {
    await supervisor.reconcile();
    reported = false;
  } catch {
    if (!reported)
      process.stderr.write(
        'Supervisor reconciliation unavailable; runner units remain independent.\n',
      );
    reported = true;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 1000));
}
