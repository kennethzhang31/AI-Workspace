import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createFolderOpener, createNativeDirectoryPicker } from '../src/native-directory.js';

function fixture(
  timeoutMs = 1000,
  environment: NodeJS.ProcessEnv = { DISPLAY: ':0' },
  platform: NodeJS.Platform = 'linux',
) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => {
      queueMicrotask(() => child.emit('close', null));
      return true;
    }),
  });
  const launch = vi.fn(() => child) as unknown as typeof spawn;
  return {
    child,
    launch,
    pick: createNativeDirectoryPicker({ launch, environment, timeoutMs, platform }),
  };
}
afterEach(() => vi.restoreAllMocks());

it('macOS uses only a static choose-folder script and distinguishes cancellation from failure', async () => {
  for (const mode of ['selected', 'cancelled', 'failed']) {
    const f = fixture(1000, { HOME: '/tmp', SECRET: 'not-inherited' }, 'darwin');
    const pending = f.pick('/tmp/" & do shell script "bad', new AbortController().signal);
    const args = vi.mocked(f.launch).mock.calls[0];
    expect(args?.[0]).toBe('/usr/bin/osascript');
    expect(args?.[1]).toEqual([
      '-e',
      'try\nreturn POSIX path of (choose folder with prompt "Select project folder")\non error number -128\nreturn ""\nend try',
    ]);
    expect(args?.[2]).toMatchObject({ shell: false, detached: true, env: { HOME: '/tmp' } });
    if (mode === 'selected') f.child.stdout.write('/tmp/folder/\n');
    else f.child.stdout.write('\n');
    f.child.emit('close', mode === 'failed' ? 1 : 0);
    if (mode === 'failed') await expect(pending).rejects.toThrow('chooser failed');
    else
      await expect(pending).resolves.toEqual(
        mode === 'selected'
          ? { status: 'selected', path: '/tmp/folder/' }
          : { status: 'cancelled' },
      );
  }
});

it('accepts a Wayland socket without requiring an X11 DISPLAY', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-wayland-test-'));
  const socket = createServer();
  try {
    await new Promise<void>((resolve) => socket.listen(join(directory, 'wayland-test'), resolve));
    const f = fixture(1000, { XDG_RUNTIME_DIR: directory, WAYLAND_DISPLAY: 'wayland-test' });
    const pending = f.pick(undefined, new AbortController().signal);
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledOnce());
    f.child.emit('close', 1);
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it('reaps real non-desktop process groups on timeout and request abort', async () => {
  for (const mode of ['timeout', 'abort']) {
    let child: ReturnType<typeof spawn> | undefined;
    const launch = ((_file, _args, options) => {
      child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options ?? {});
      return child;
    }) as typeof spawn;
    const pick = createNativeDirectoryPicker({
      launch,
      environment: { DISPLAY: ':0' },
      timeoutMs: 30,
      platform: 'linux',
    });
    const controller = new AbortController();
    const pending = pick(undefined, controller.signal);
    const rejected = expect(pending).rejects.toThrow(
      mode === 'abort' ? 'request closed' : 'timed out',
    );
    if (mode === 'abort') controller.abort();
    await rejected;
    expect(child?.signalCode).toBe('SIGKILL');
    expect(() => process.kill(child?.pid ?? 0, 0)).toThrow();
  }
});

it('uses fixed executable, no shell and a restricted environment; distinguishes selection and cancel', async () => {
  const f = fixture();
  const selected = f.pick('/tmp/a;touch nope', new AbortController().signal);
  expect(f.launch).toHaveBeenCalledWith(
    '/usr/bin/zenity',
    [
      '--file-selection',
      '--directory',
      '--title=Select project folder',
      '--filename=/tmp/a;touch nope/',
    ],
    expect.objectContaining({ shell: false, detached: true, env: { DISPLAY: ':0' } }),
  );
  f.child.stdout.write('/tmp/a\n');
  f.child.emit('close', 0);
  await expect(selected).resolves.toEqual({ status: 'selected', path: '/tmp/a' });
  const cancel = fixture();
  const cancelled = cancel.pick(undefined, new AbortController().signal);
  cancel.child.emit('close', 1);
  await expect(cancelled).resolves.toEqual({ status: 'cancelled' });
});

it.each(['linux', 'darwin'] as const)(
  'holds the engine-wide lock until killed process closes on abort and timeout (%s)',
  async (platform) => {
    for (const mode of ['abort', 'timeout']) {
      const f = fixture(10, { DISPLAY: ':0' }, platform);
      const controller = new AbortController();
      const pending = f.pick(undefined, controller.signal);
      const rejected = expect(pending).rejects.toThrow(
        mode === 'abort' ? 'request closed' : 'timed out',
      );
      await expect(fixture().pick(undefined, new AbortController().signal)).rejects.toThrow(
        'already open',
      );
      if (mode === 'abort') controller.abort();
      await rejected;
      expect(f.child.kill).toHaveBeenCalledWith('SIGKILL');
    }
  },
);

it.each(['linux', 'darwin'] as const)(
  'fails closed on missing session, missing executable, failed exit and excessive output (%s)',
  async (platform) => {
    const missing = fixture(1000, {});
    await expect(missing.pick(undefined, new AbortController().signal)).rejects.toThrow(
      'graphical session',
    );
    expect(missing.launch).not.toHaveBeenCalled();
    const wayland = fixture(1000, {
      WAYLAND_DISPLAY: 'missing-wayland-socket',
      XDG_RUNTIME_DIR: '/nonexistent',
      DISPLAY: ':0',
    });
    await expect(wayland.pick(undefined, new AbortController().signal)).rejects.toThrow('Wayland');
    expect(wayland.launch).not.toHaveBeenCalled();
    for (const mode of ['missing', 'exit', 'output', 'invalid']) {
      const f = fixture(1000, { DISPLAY: ':0' }, platform);
      const pending = f.pick(undefined, new AbortController().signal);
      const rejected = expect(pending).rejects.toThrow();
      if (mode === 'missing') f.child.emit('error', new Error('ENOENT'));
      if (mode === 'output') f.child.stderr.write(Buffer.alloc(16385));
      else {
        if (mode === 'invalid') f.child.stdout.write('relative\n');
        f.child.emit('close', mode === 'invalid' ? 0 : 2);
      }
      await rejected;
    }
  },
);

it('opens an existing directory with a static launcher and only desktop environment', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'open-folder-test-'));
  try {
    for (const [platform, command] of [
      ['linux', '/usr/bin/xdg-open'],
      ['darwin', '/usr/bin/open'],
    ] as const) {
      const f = fixture(1000, { DISPLAY: ':0', SECRET: 'not-inherited' }, platform);
      const open = createFolderOpener({
        launch: f.launch,
        environment: { DISPLAY: ':0', SECRET: 'not-inherited' },
        platform,
      });
      const pending = open(directory);
      await vi.waitFor(() => expect(f.launch).toHaveBeenCalledOnce());
      expect(vi.mocked(f.launch).mock.calls[0]).toEqual([
        command,
        [directory],
        { shell: false, detached: true, env: { DISPLAY: ':0' }, stdio: 'ignore' },
      ]);
      f.child.emit('close', 0);
      await expect(pending).resolves.toEqual({ status: 'opened' });
    }
    const failing = fixture();
    const open = createFolderOpener({ launch: failing.launch, platform: 'linux' });
    const pending = open(directory);
    await vi.waitFor(() => expect(failing.launch).toHaveBeenCalledOnce());
    failing.child.emit('close', 4);
    await expect(pending).rejects.toThrow('could not open the folder');
    const missing = fixture();
    await expect(
      createFolderOpener({ launch: missing.launch, platform: 'linux' })(join(directory, 'gone')),
    ).rejects.toThrow('no longer exists');
    expect(missing.launch).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
