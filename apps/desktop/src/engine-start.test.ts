import { describe, expect, it } from 'vitest';
import { chooseStartStrategy } from './engine-start.js';

describe('start strategy', () => {
  const base = { unitInstalled: false, engineSourceExists: true, webBuilt: true };
  it('prefers an installed systemd unit', () => {
    expect(chooseStartStrategy({ ...base, unitInstalled: true, webBuilt: false })).toBe('systemd');
  });
  it('spawns from the checkout when the web build exists', () => {
    expect(chooseStartStrategy(base)).toBe('spawn');
  });
  it('asks for a web build first', () => {
    expect(chooseStartStrategy({ ...base, webBuilt: false })).toBe('build-web');
  });
  it('reports missing engine sources', () => {
    expect(chooseStartStrategy({ ...base, engineSourceExists: false })).toBe('no-sources');
  });
});
