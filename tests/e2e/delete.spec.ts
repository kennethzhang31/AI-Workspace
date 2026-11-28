import { expect, type Page, test } from '@playwright/test';

const createdAt = '2026-10-24T12:00:00Z';
const project = { id: 'p', name: 'Research', path: null, instructions: '', createdAt };
const session = (id: string, title: string) => ({
  id,
  projectId: 'p',
  title,
  createdAt,
  parentSessionId: null,
});
const chat = {
  id: 'c1',
  projectId: null,
  title: 'Notes',
  modelId: 'fake-model',
  activeResponseId: null,
  createdAt,
  updatedAt: createdAt,
};

/**
 * A stateful stand-in for the engine's workspace and chat endpoints. Every other API call is
 * answered 404 here, so nothing reaches a real engine.
 */
async function mockEngine(
  page: Page,
  options: { dirtyFirst?: boolean; failFirst?: string; failDelayMs?: number } = {},
) {
  const requests: { path: string; body: unknown }[] = [];
  let sessions = [session('s1', 'Old session'), session('s2', 'Keep session')];
  let chats = [chat];
  let dirty = options.dirtyFirst ?? false;
  let failure = options.failFirst ?? '';
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const sessionDelete = /^\/api\/v1\/sessions\/([^/]+)\/delete$/.exec(path);
    if (request.method() === 'POST' && sessionDelete) {
      const id = decodeURIComponent(sessionDelete[1] ?? '');
      const body = request.postDataJSON() ?? {};
      requests.push({ path, body });
      if (failure) {
        const error = failure;
        failure = '';
        // A slow engine answers late, after the user may have moved on.
        await new Promise((resolve) => setTimeout(resolve, options.failDelayMs ?? 0));
        return route.fulfill({ status: 409, json: { error } });
      }
      if (dirty && !(body as { force?: boolean }).force) {
        dirty = false;
        return route.fulfill({
          status: 409,
          json: {
            error: 'A worktree has uncommitted changes. Confirm to delete them.',
            code: 'worktree_dirty',
          },
        });
      }
      const removed = sessions.filter((item) => item.id === id).map((item) => item.id);
      sessions = sessions.filter((item) => !removed.includes(item.id));
      return route.fulfill({ json: { deleted: true, sessionIds: removed } });
    }
    const chatDelete = /^\/api\/v1\/chat\/conversations\/([^/]+)\/delete$/.exec(path);
    if (request.method() === 'POST' && chatDelete) {
      const id = decodeURIComponent(chatDelete[1] ?? '');
      requests.push({ path, body: request.postDataJSON() ?? {} });
      chats = chats.filter((item) => item.id !== id);
      return route.fulfill({ json: { deleted: true } });
    }
    if (path === '/api/v1/state')
      return route.fulfill({
        json: {
          projects: [project],
          sessions,
          runs: [],
          approvals: [],
          activity: [],
          agents: sessions.map((item) => ({
            sessionId: item.id,
            role: 'single',
            runtime: null,
            status: 'idle',
            pendingApprovals: 0,
            turns: 0,
            lastActivityAt: null,
            lastError: null,
            worktree: false,
          })),
        },
      });
    if (path === '/api/v1/chat/config')
      return route.fulfill({ json: { available: false, models: [] } });
    if (path === '/api/v1/chat/conversations')
      return route.fulfill({ json: { conversations: chats, nextCursor: null } });
    const transcript = /^\/api\/v1\/chat\/conversations\/([^/]+)$/.exec(path);
    if (transcript && chats.some((item) => item.id === transcript[1]))
      return route.fulfill({
        json: { conversation: chats.find((item) => item.id === transcript[1]), messages: [] },
      });
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
  return { requests, sessionTitles: () => sessions.map((item) => item.title) };
}

test('deleting the open session confirms, removes its row and leaves the session', async ({
  page,
}) => {
  const engine = await mockEngine(page);
  const messages: string[] = [];
  page.on('dialog', (dialog) => {
    messages.push(dialog.message());
    void dialog.accept();
  });
  await page.goto('/project/p/sessions/s1');
  const sidebar = page.locator('.session-list');
  await sidebar.getByRole('button', { name: 'Delete session Old session', exact: true }).click();
  await expect(page).toHaveURL('/project/p');
  await expect(sidebar.getByRole('button', { name: 'Old session', exact: true })).toHaveCount(0);
  await expect(sidebar.getByRole('button', { name: 'Keep session', exact: true })).toBeVisible();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Delete "Old session"?');
  expect(messages[0]).toContain('cannot be undone');
  expect(engine.requests).toEqual([{ path: '/api/v1/sessions/s1/delete', body: {} }]);
});

test('cancelling the confirm sends no delete and keeps the row', async ({ page }) => {
  const engine = await mockEngine(page);
  page.on('dialog', (dialog) => void dialog.dismiss());
  await page.goto('/project/p/sessions/s1');
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Delete session Old session', exact: true })
    .click();
  await expect(page).toHaveURL('/project/p/sessions/s1');
  await expect(
    page.locator('.session-list').getByRole('button', { name: 'Old session', exact: true }),
  ).toBeVisible();
  expect(engine.requests).toEqual([]);
});

test('uncommitted worktree changes need a second confirm before the forced delete', async ({
  page,
}) => {
  const engine = await mockEngine(page, { dirtyFirst: true });
  const messages: string[] = [];
  page.on('dialog', (dialog) => {
    messages.push(dialog.message());
    void dialog.accept();
  });
  await page.goto('/project/p');
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Delete session Old session', exact: true })
    .click();
  await expect(
    page.locator('.session-list').getByRole('button', { name: 'Old session', exact: true }),
  ).toHaveCount(0);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain('uncommitted changes');
  expect(engine.requests).toEqual([
    { path: '/api/v1/sessions/s1/delete', body: {} },
    { path: '/api/v1/sessions/s1/delete', body: { force: true } },
  ]);
});

test('deleting the open chat returns to the chat home and removes its row', async ({ page }) => {
  const engine = await mockEngine(page);
  const messages: string[] = [];
  page.on('dialog', (dialog) => {
    messages.push(dialog.message());
    void dialog.accept();
  });
  await page.goto('/chat/c1');
  const history = page.locator('.sidebar-chats');
  await history.getByRole('button', { name: 'Delete chat Notes', exact: true }).click();
  await expect(page).toHaveURL('/chat');
  await expect(history.getByRole('button', { name: 'Notes', exact: true })).toHaveCount(0);
  expect(messages[0]).toContain('Delete "Notes"?');
  expect(engine.requests).toEqual([{ path: '/api/v1/chat/conversations/c1/delete', body: {} }]);
});

test('a delete error is cleared when the user navigates to another item', async ({ page }) => {
  await mockEngine(page, {
    failFirst: 'Background work for this session is still running. Try again when it finishes.',
  });
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto('/project/p/sessions/s1');
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Delete session Old session', exact: true })
    .click();
  await expect(page.getByRole('alert')).toContainText('Background work for this session');
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Keep session', exact: true })
    .click();
  await expect(page).toHaveURL('/project/p/sessions/s2');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a delete error does not survive a sidebar or browser navigation', async ({ page }) => {
  await mockEngine(page, {
    failFirst: 'Background work for this session is still running. Try again when it finishes.',
  });
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto('/project/p/sessions/s1');
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Delete session Old session', exact: true })
    .click();
  await expect(page.getByRole('alert')).toContainText('Background work for this session');
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  await expect(page).toHaveURL('/chat');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL('/project/p/sessions/s1');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a delete that fails after the user has moved on does not report on the new page', async ({
  page,
}) => {
  await mockEngine(page, {
    failFirst: 'Background work for this session is still running. Try again when it finishes.',
    failDelayMs: 800,
  });
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto('/project/p/sessions/s1');
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Delete session Old session', exact: true })
    .click();
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Keep session', exact: true })
    .click();
  await expect(page).toHaveURL('/project/p/sessions/s2');
  await page.waitForTimeout(1500);
  await expect(page.getByRole('alert')).toHaveCount(0);
});
