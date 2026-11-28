import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  session,
  shell,
  Tray,
} from 'electron';
import { chooseStartStrategy } from './engine-start.js';
import {
  itemToNotify,
  type NeedsItem,
  type NeedsSummary,
  notificationText,
  summarizeNeeds,
} from './needs.js';
import { offlineUrl } from './offline.js';
import { engineUrl, isAllowedUrl, isExternalHttpUrl } from './urls.js';

const run = promisify(execFile);
const ENGINE_URL = engineUrl(process.env.AI_WORKSPACE_DESKTOP_URL);
const ENGINE_ORIGIN = new URL(ENGINE_URL).origin;
const UNIT = 'ai-workspace-engine.service';
// `pnpm package` records the checkout it was built from, since a packaged app runs from /tmp or /opt.
function bakedRepo(): string | undefined {
  try {
    const { repo } = JSON.parse(readFileSync(join(import.meta.dirname, 'repo.json'), 'utf8'));
    return typeof repo === 'string' ? repo : undefined;
  } catch {
    return undefined;
  }
}
const repoRoot =
  process.env.AI_WORKSPACE_REPO ?? bakedRepo() ?? resolve(import.meta.dirname, '../../..');
const engineSource = join(repoRoot, 'packages/engine/src/main.ts');
const webIndex = join(repoRoot, 'apps/web/dist/index.html');

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let engine: ChildProcess | null = null;
let currentOffline: string | undefined;
let quitting = false;
let needsKeys: Set<string> | null = null;
let lastSummary: NeedsSummary | null = null;
let startPromise: Promise<void> | null = null;
let polling = false;

const healthy = async (): Promise<boolean> => {
  try {
    const response = await fetch(`${ENGINE_URL}/health`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
};

function show(): void {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

const load = (url: string): void => {
  window?.loadURL(url).catch(() => {});
};

function showOffline(message: string): void {
  currentOffline = offlineUrl(message);
  load(currentOffline);
}

/** Opens the engine in the window, or the offline page when it does not answer. */
async function connect(): Promise<void> {
  if (await healthy()) {
    currentOffline = undefined;
    load(ENGINE_URL);
  } else showOffline('The workspace engine is not answering.');
}

async function waitForEngine(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (await healthy()) return connect();
    await new Promise((r) => setTimeout(r, 500));
  }
  showOffline('The engine did not start in time. See the log in the app logs folder.');
}

async function startEngineOnce(): Promise<void> {
  const unitInstalled = await run('systemctl', ['--user', 'cat', UNIT]).then(
    () => true,
    () => false,
  );
  const strategy = chooseStartStrategy({
    unitInstalled,
    engineSourceExists: existsSync(engineSource),
    webBuilt: existsSync(webIndex),
  });
  if (strategy === 'no-sources')
    return showOffline(
      `No engine checkout at ${repoRoot}. Set AI_WORKSPACE_REPO to the repository path.`,
    );
  if (strategy === 'build-web')
    return showOffline('The web UI is not built. Run: pnpm --filter @ai-workspace/web build');
  showOffline('Starting the engine...');
  if (strategy === 'systemd') {
    try {
      await run('systemctl', ['--user', 'start', UNIT]);
    } catch {
      return showOffline(`Could not start ${UNIT}.`);
    }
  } else if (!engine) {
    mkdirSync(app.getPath('logs'), { recursive: true });
    const log = openSync(join(app.getPath('logs'), 'engine.log'), 'a');
    const child = spawn(
      'node',
      [
        '--import',
        join(repoRoot, 'node_modules/tsx/dist/loader.mjs'),
        `--env-file-if-exists=${join(repoRoot, '.env')}`,
        engineSource,
      ],
      {
        cwd: join(repoRoot, 'packages/engine'),
        stdio: ['ignore', log, log],
        env: {
          ...process.env,
          PORT: new URL(ENGINE_URL).port || '80',
          AI_WORKSPACE_ORIGIN: ENGINE_ORIGIN,
        },
      },
    );
    closeSync(log); // the child holds its own copy
    engine = child;
    child.once('error', (error) => {
      if (engine === child) engine = null;
      updateTray(lastSummary);
      showOffline(`Could not start the engine: ${error.message}`);
    });
    child.once('exit', () => {
      if (engine === child) engine = null;
      updateTray(lastSummary);
    });
    updateTray(lastSummary);
  }
  await waitForEngine();
}

/** One start at a time; clicks while a start is running join it. */
function startEngine(): Promise<void> {
  startPromise ??= startEngineOnce()
    .catch((error: Error) => showOffline(`Could not start the engine: ${error.message}`))
    .finally(() => {
      startPromise = null;
    });
  return startPromise;
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'AI Workspace',
    show: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(import.meta.dirname, 'preload.cjs'),
    },
  });
  window.removeMenu();
  window.once('ready-to-show', () => window?.show());
  // The page sets its own title; keep the window name stable.
  window.on('page-title-updated', (event) => event.preventDefault());
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window?.hide();
  });
  const { webContents } = window;
  // Covers every frame; will-redirect covers server redirects.
  const guard = (event: Electron.Event & { url: string; isMainFrame?: boolean }) => {
    if (isAllowedUrl(event.url, ENGINE_ORIGIN, currentOffline)) return;
    event.preventDefault();
    if (event.isMainFrame !== false && isExternalHttpUrl(event.url))
      void shell.openExternal(event.url);
  };
  webContents.on('will-frame-navigate', guard);
  webContents.on('will-redirect', guard);
  webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    // -3 is a navigation that was replaced by another one.
    if (isMainFrame && code !== -3 && !url.startsWith('data:'))
      showOffline(`Could not load the engine: ${description}`);
  });
  webContents.on('render-process-gone', () => void connect());
  webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  void connect();
}

// Only the offline page may ask for an engine start.
const fromOfflinePage = (event: Electron.IpcMainEvent) =>
  window !== null &&
  currentOffline !== undefined &&
  event.sender.id === window.webContents.id &&
  event.senderFrame === window.webContents.mainFrame &&
  event.senderFrame.url.startsWith('data:text/html');
ipcMain.on('engine:start', (event) => {
  if (fromOfflinePage(event)) void startEngine();
});
ipcMain.on('engine:retry', (event) => {
  if (fromOfflinePage(event)) void connect();
});

function updateTray(summary: NeedsSummary | null): void {
  lastSummary = summary;
  if (!tray) return;
  const label = summary ? `${summary.count} need you` : 'Engine unreachable';
  tray.setToolTip(`AI Workspace: ${label}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show', click: show },
      { label, enabled: false },
      { type: 'separator' },
      {
        label: engine ? 'Quit (stops engine)' : 'Quit',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${ENGINE_URL}${path}`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function pollNeeds(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const { projects } = await getJson<{ projects: { id: string }[] }>('/api/v1/state');
    const lists = await Promise.all(
      projects.map(
        async ({ id }) =>
          (
            await getJson<{ items: NeedsItem[] }>(
              `/api/v1/projects/${encodeURIComponent(id)}/needs`,
            )
          ).items,
      ),
    );
    const summary = summarizeNeeds(lists);
    const fresh = itemToNotify(needsKeys, summary);
    needsKeys = summary.keys;
    updateTray(summary);
    if (fresh && Notification.isSupported()) {
      const note = new Notification({
        title: 'AI Workspace needs you',
        body: notificationText(`${fresh.sessionTitle} (${fresh.kind})`),
      });
      note.on('click', show);
      note.show();
    }
  } catch {
    updateTray(null);
    // The engine went away while the app was showing it.
    if (currentOffline === undefined && !startPromise) showOffline('The engine stopped answering.');
  } finally {
    polling = false;
  }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', show);
  app.on('before-quit', () => {
    quitting = true;
    engine?.kill();
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());
  // The UI only copies text to the clipboard; every other permission is denied.
  const allowed = (permission: string, origin: string) =>
    permission === 'clipboard-sanitized-write' && origin === ENGINE_ORIGIN;
  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
      callback(allowed(permission, new URL(details.requestingUrl).origin)),
    );
    session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) =>
      allowed(permission, origin),
    );
    createWindow();
    tray = new Tray(nativeImage.createFromPath(join(import.meta.dirname, '../assets/icon.png')));
    tray.on('click', show);
    updateTray(null);
    void pollNeeds();
    setInterval(() => void pollNeeds(), 15_000);
  });
  // The tray keeps the app running with every window hidden.
  app.on('window-all-closed', () => {});
}
