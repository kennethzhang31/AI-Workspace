import { appendFileSync } from 'node:fs';

const mode = process.argv[2];
const trace = process.argv[3];
const args = process.argv.slice(4);
appendFileSync(
  trace,
  `${JSON.stringify({ pid: process.pid, args, env: Object.keys(process.env) })}\n`,
);
if (args.includes('--version')) {
  process.stdout.write(mode === 'version' ? '0.0.1 (Claude Code)\n' : '2.1.309 (Claude Code)\n');
} else if (args[0] === 'auth') {
  process.stdout.write(
    JSON.stringify({
      loggedIn: true,
      authMethod: mode === 'auth' ? 'apiKey' : 'claude.ai',
      apiProvider: 'firstParty',
    }),
  );
} else {
  if (mode === 'stderr-limit') process.stderr.write('x'.repeat(300000));
  if (mode === 'stdout-limit') process.stdout.write('x'.repeat(9 * 1024 * 1024));
  if (mode === 'ignore-term') process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
