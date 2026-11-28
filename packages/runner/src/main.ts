import { RunnerClient } from './client.js';
import { RunnerOutbox } from './outbox.js';

let outbox: RunnerOutbox | undefined;
const controller = new AbortController();
const interrupt = () => controller.abort();
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
  const args = process.argv.slice(2);
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (
      !key ||
      !['--db', '--engine'].includes(key) ||
      values.has(key) ||
      !value ||
      value.startsWith('--')
    )
      throw new Error();
    values.set(key, value);
  }
  const filename = values.get('--db');
  const engineUrl = values.get('--engine');
  const token = process.env.AI_WORKSPACE_RUNNER_TOKEN;
  if (!filename || !engineUrl || !token) throw new Error();
  outbox = RunnerOutbox.openExisting(filename);
  const client = new RunnerClient({ engineUrl, token, scope: outbox.scope });
  const result = await outbox.deliver(client, { signal: controller.signal });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.remaining > 0 ? 1 : 0;
} catch {
  process.stderr.write(
    'Runner delivery failed. Usage: deliver --db PATH --engine http://127.0.0.1:PORT; set AI_WORKSPACE_RUNNER_TOKEN.\n',
  );
  process.exitCode = controller.signal.aborted ? 130 : 1;
} finally {
  outbox?.close();
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
}
