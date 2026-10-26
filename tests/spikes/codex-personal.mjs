import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.argv.length !== 3 || process.argv[2] !== '--run') {
  process.stderr.write('Usage: node tests/spikes/codex-personal.mjs --run\n');
  process.exit(2);
}

let directory;
const controller = new AbortController();
const abort = () => controller.abort();
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
const timer = setTimeout(abort, 90_000);
try {
  // Exercise the product adapter, keeping one copy of the security-sensitive profile.
  const { tsImport } = await import('tsx/esm/api');
  const { CODEX_VERSION, startCodexTurn } = await tsImport(
    '../../packages/runtimes/src/index.ts',
    import.meta.url,
  );
  directory = await mkdtemp(join(tmpdir(), 'aiws-codex-personal-'));
  const marker = 'AI_WORKSPACE_CODEX_OK';
  const result = await startCodexTurn({
    cwd: directory,
    signal: controller.signal,
    prompt: `Reply exactly ${marker}. Do not use tools.`,
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.text.trim(), marker);
  assert.deepEqual(await readdir(directory), []);
  process.stdout.write(
    `${JSON.stringify({
      runtime: 'codex-app-server',
      version: CODEX_VERSION,
      auth: 'chatgpt',
      mode: 'text-only',
      directoryUnchanged: true,
      result: 'passed',
    })}\n`,
  );
} catch {
  process.stderr.write('{"runtime":"codex-app-server","result":"failed"}\n');
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  process.removeListener('SIGINT', abort);
  process.removeListener('SIGTERM', abort);
  if (directory) await rm(directory, { recursive: true, force: true });
}
