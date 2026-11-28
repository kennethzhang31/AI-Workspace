export type StartStrategy = 'systemd' | 'spawn' | 'build-web' | 'no-sources';

/** How "Start engine" runs: an installed user unit wins; otherwise spawn from the repo checkout. */
export function chooseStartStrategy(state: {
  unitInstalled: boolean;
  engineSourceExists: boolean;
  webBuilt: boolean;
}): StartStrategy {
  if (state.unitInstalled) return 'systemd';
  if (!state.engineSourceExists) return 'no-sources';
  return state.webBuilt ? 'spawn' : 'build-web';
}
