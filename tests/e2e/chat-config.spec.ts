import { expect, test } from '@playwright/test';

test('Chat configuration 404 explains missing endpoint and can retry while connected', async ({
  page,
}) => {
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({ json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] } }),
  );
  await page.route('**/api/v1/chat/conversations', (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  const id = '00000000-0000-4000-8000-000000000001';
  const timestamp = '2026-10-24T12:00:00Z';
  await page.route(`**/api/v1/chat/conversations/${id}`, (route) =>
    route.fulfill({
      json: {
        conversation: {
          id,
          title: 'Saved conversation',
          projectId: null,
          modelId: 'fake-model',
          activeResponseId: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        messages: [
          {
            id: '00000000-0000-4000-8000-000000000002',
            conversationId: id,
            sequence: 1,
            role: 'user',
            status: 'complete',
            content: 'Keep this saved message',
            thinking: '',
            tools: [],
            modelId: 'fake-model',
            errorCode: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ],
      },
    }),
  );
  let requests = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/v1/chat/config', async (route) => {
    expect(route.request().headers().authorization).toBeUndefined();
    if (++requests === 1) {
      await route.fulfill({ status: 404, json: { error: 'untrusted-server-echo' } });
    } else {
      await gate;
      await route.fulfill({ json: { available: true, models: ['fake-model'] } });
    }
  });
  await page.goto(`/chat/${id}`);
  await expect(page.getByRole('alert')).toHaveText(
    'Chat configuration endpoint was not found (HTTP 404). Check the engine connection; if the engine was recently updated, restart it and retry.',
  );
  const retry = page.getByRole('button', { name: 'Retry Chat configuration', exact: true });
  await expect(page.getByText('Keep this saved message', { exact: true })).toBeVisible();
  await retry.click();
  await expect(retry).toBeDisabled();
  await expect(retry).toHaveAttribute('aria-busy', 'true');
  release();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('Message', { exact: true })).toBeEnabled();
  await expect(page.getByText('Keep this saved message', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(`/chat/${id}`);
  await expect(page.getByLabel('Engine token')).toHaveCount(0);
  expect(requests).toBe(2);
});

for (const failure of [401, 502, 'network', 'html', 'shape', 'unavailable'] as const) {
  test(`Chat configuration diagnoses ${failure} safely`, async ({ page }) => {
    await page.route('**/api/v1/state', (route) =>
      route.fulfill({
        json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] },
      }),
    );
    await page.route('**/api/v1/chat/conversations', (route) =>
      route.fulfill({ json: { conversations: [], nextCursor: null } }),
    );
    await page.route('**/api/v1/chat/config', (route) => {
      if (failure === 'network') return route.abort('failed');
      if (failure === 'html')
        return route.fulfill({
          contentType: 'text/html',
          body: '<html>untrusted-server-echo</html>',
        });
      if (failure === 'shape')
        return route.fulfill({ json: { available: true, models: 'untrusted-server-echo' } });
      if (failure === 'unavailable')
        return route.fulfill({ json: { available: false, models: [] } });
      return route.fulfill({
        status: failure,
        json: { error: 'untrusted-server-echo', key: 'untrusted-server-echo' },
      });
    });
    await page.goto('/chat');
    if (failure === 'unavailable') {
      await expect(page.getByText('Chat provider not configured', { exact: true })).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
    } else {
      const expected =
        failure === 401
          ? 'Engine rejected local access. Check the engine/proxy version and restart the engine if it was updated.'
          : failure === 502
            ? 'Engine could not load Chat configuration (HTTP 502). Retry, or check the engine connection.'
            : failure === 'network'
              ? 'Cannot reach the engine to load Chat configuration. Check the engine connection and retry.'
              : 'Engine returned invalid Chat configuration. Check the engine connection and retry.';
      await expect(page.getByRole('alert')).toHaveText(expected);
      await expect(
        page.getByRole('button', { name: 'Retry Chat configuration', exact: true }),
      ).toBeEnabled();
    }
    await expect(page.getByRole('button', { name: 'New chat', exact: true }).last()).toBeDisabled();
    await expect(page.locator('body')).not.toContainText('untrusted-server-echo');
  });
}

test('late config retry cannot populate a remounted workspace', async ({ page }) => {
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({ json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] } }),
  );
  await page.route('**/api/v1/chat/conversations', (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  let requests = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = () => {};
  const pending = new Promise<void>((resolve) => {
    started = resolve;
  });
  let delivered = () => {};
  const lateDelivered = new Promise<void>((resolve) => {
    delivered = resolve;
  });
  await page.route('**/api/v1/chat/config', async (route) => {
    requests++;
    if (requests === 1) return route.fulfill({ status: 404, json: {} });
    if (requests === 2) {
      started();
      await gate;
      await route.fulfill({ json: { available: true, models: ['discarded-connection-model'] } });
      delivered();
      return;
    }
    return route.fulfill({ json: { available: false, models: [] } });
  });
  await page.goto('/chat');
  await expect(page.getByRole('alert')).toContainText('Chat configuration endpoint was not found');
  await page.getByRole('button', { name: 'Retry Chat configuration', exact: true }).click();
  await pending;
  await page.evaluate(() => {
    history.pushState(null, '', '/missing-view');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await page.getByRole('link', { name: 'Return to Projects', exact: true }).click();
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  await expect(page.getByText('Chat provider not configured', { exact: true })).toBeVisible();
  release();
  await lateDelivered;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await expect(page.getByRole('button', { name: 'New chat', exact: true }).last()).toBeDisabled();
  await expect(page.getByText('Chat provider not configured', { exact: true })).toBeVisible();
  expect(requests).toBeGreaterThanOrEqual(3);
});
