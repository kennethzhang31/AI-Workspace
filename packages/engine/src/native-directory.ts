import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { WorkspaceError } from '@ai-workspace/shared';

let active = false;
// Only graphical-session essentials are inherited; no provider secrets or loader overrides.
function desktopEnvironment(environment: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'HOME',
    'LANG',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'XAUTHORITY',
  ]) {
    if (environment[key] !== undefined) env[key] = environment[key];
  }
  return env;
}
export function validDirectoryPath(path: unknown): path is string {
  return (
    typeof path === 'string' && isAbsolute(path) && path.length <= 4096 && !path.includes('\0')
  );
}

// Dependencies are engine-owned test seams, never request parameters.
export function createNativeDirectoryPicker({
  launch = spawn,
  environment = process.env,
  platform = process.platform,
  timeoutMs = 120_000,
} = {}) {
  return async (path: string | undefined, signal: AbortSignal) => {
    if (active) throw new WorkspaceError(409, 'A workstation folder chooser is already open');
    active = true;
    try {
      if (platform !== 'linux' && platform !== 'darwin')
        throw new WorkspaceError(
          503,
          'Native folder selection requires Linux with Zenity or macOS',
        );
      const wayland = environment.WAYLAND_DISPLAY;
      if (platform === 'linux' && wayland) {
        const socket = isAbsolute(wayland)
          ? wayland
          : environment.XDG_RUNTIME_DIR
            ? join(environment.XDG_RUNTIME_DIR, wayland)
            : '';
        if (
          !socket ||
          !(await stat(socket).then(
            (s) => s.isSocket(),
            () => false,
          ))
        )
          throw new WorkspaceError(
            503,
            'Workstation graphical session is unavailable (Wayland); start the engine in the logged-in desktop session or import its session environment and restart the engine',
          );
      } else if (platform === 'linux' && !environment.DISPLAY) {
        throw new WorkspaceError(
          503,
          'Workstation graphical session is unavailable; start the engine in the logged-in desktop session or import its session environment and restart the engine',
        );
      }
      if (signal.aborted) throw new WorkspaceError(503, 'Folder selection request closed');
      const env = desktopEnvironment(environment);
      return await new Promise<{ status: 'selected'; path: string } | { status: 'cancelled' }>(
        (resolve, reject) => {
          const child = launch(
            platform === 'darwin' ? '/usr/bin/osascript' : '/usr/bin/zenity',
            platform === 'darwin'
              ? [
                  '-e',
                  'try\nreturn POSIX path of (choose folder with prompt "Select project folder")\non error number -128\nreturn ""\nend try',
                ]
              : [
                  '--file-selection',
                  '--directory',
                  '--title=Select project folder',
                  ...(path ? [`--filename=${path.endsWith('/') ? path : `${path}/`}`] : []),
                ],
            { shell: false, detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let output = Buffer.alloc(0);
          let bytes = 0;
          let failure: WorkspaceError | undefined;
          const kill = (error: WorkspaceError) => {
            failure ??= error;
            if (child.pid) {
              try {
                process.kill(-child.pid, 'SIGKILL');
              } catch {
                child.kill('SIGKILL');
              }
            } else child.kill('SIGKILL');
          };
          const abort = () => kill(new WorkspaceError(503, 'Folder selection request closed'));
          const timer = setTimeout(
            () => kill(new WorkspaceError(503, 'Workstation folder chooser timed out')),
            timeoutMs,
          );
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
          for (const stream of [child.stdout, child.stderr])
            stream?.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              if (bytes > 16_384)
                kill(new WorkspaceError(503, 'Workstation folder chooser exceeded output limit'));
              else if (stream === child.stdout) output = Buffer.concat([output, chunk]);
            });
          child.on('error', () => {
            failure ??= new WorkspaceError(
              503,
              `Workstation folder chooser unavailable; check ${platform === 'darwin' ? '/usr/bin/osascript' : '/usr/bin/zenity (install Zenity)'}`,
            );
          });
          child.on('close', (code) => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            if (failure) return reject(failure);
            const selected = output.toString('utf8').replace(/\n$/, '');
            if (
              (platform === 'linux' && code === 1) ||
              (platform === 'darwin' && code === 0 && selected === '')
            )
              return resolve({ status: 'cancelled' });
            if (code !== 0 || !validDirectoryPath(selected))
              return reject(
                new WorkspaceError(
                  503,
                  'Workstation folder chooser failed; check desktop-session access and the installed native chooser, then retry Browse',
                ),
              );
            resolve({ status: 'selected', path: selected });
          });
        },
      );
    } finally {
      active = false;
    }
  };
}

/** Shows a project's own directory in the desktop file manager. The path comes from the store. */
export function createFolderOpener({
  launch = spawn,
  environment = process.env,
  platform = process.platform,
  timeoutMs = 10_000,
} = {}) {
  return async (path: string) => {
    if (platform !== 'linux' && platform !== 'darwin')
      throw new WorkspaceError(503, 'Opening folders requires Linux with xdg-open or macOS');
    if (
      !validDirectoryPath(path) ||
      !(await stat(path).then(
        (s) => s.isDirectory(),
        () => false,
      ))
    )
      throw new WorkspaceError(409, 'The project directory no longer exists');
    const command = platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open';
    await new Promise<void>((resolve, reject) => {
      const child = launch(command, [path], {
        shell: false,
        detached: true,
        env: desktopEnvironment(environment),
        stdio: 'ignore',
      });
      let failure: WorkspaceError | undefined;
      const timer = setTimeout(() => {
        failure ??= new WorkspaceError(503, 'Opening the folder timed out');
        child.kill('SIGKILL');
      }, timeoutMs);
      child.on('error', () => {
        failure ??= new WorkspaceError(503, `Could not open the folder; check ${command}`);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failure) return reject(failure);
        if (code !== 0)
          return reject(
            new WorkspaceError(
              503,
              'The desktop could not open the folder; check the file manager',
            ),
          );
        resolve();
      });
    });
    return { status: 'opened' as const };
  };
}
