import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('the eval suite live smoke script', () => {
  it('refuses to run without --run and says it spends quota', () => {
    for (const args of [[], ['--dry'], ['run']]) {
      const result = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'tests/spikes/evals-smoke.mjs', ...args],
        { encoding: 'utf8', timeout: 60_000 },
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        'Usage: node --import tsx tests/spikes/evals-smoke.mjs --run',
      );
      expect(result.stderr).toContain('spends model quota');
      expect(result.stdout).toBe('');
    }
  });
});
