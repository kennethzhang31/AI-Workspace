import { runHost } from './host.js';

process.umask(0o077);
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
try {
  if (process.argv.length !== 4 || process.argv[2] !== '--directory') throw new Error();
  await runHost({
    directory: process.argv[3] ?? '',
    invocationId: process.env.INVOCATION_ID ?? '',
    signal: controller.signal,
  });
} catch {
  process.stderr.write('Managed runner stopped; inspect the attempt and private outbox.\n');
  process.exitCode = 1;
}
