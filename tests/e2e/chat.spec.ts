import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { ChatEvent, ChatTranscript } from '../../packages/shared/src/index.js';

test('sidebar empty-state notices appear only in the selected section', async ({ page }) => {
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({ json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] } }),
  );
  await page.route('**/api/v1/chat/conversations', (route) =>
    route.fulfill({ status: 503, json: { error: 'History unavailable' } }),
  );
  await page.goto('/project');
  const sidebar = page.getByRole('complementary', { name: 'Workspace sidebar' });
  const projectNotice = sidebar.getByText('No projects yet. Create a project to get started.');
  await expect(projectNotice).toBeVisible();
  await expect(sidebar.getByText('Chat history unavailable', { exact: true })).toHaveCount(0);
  await sidebar.getByRole('link', { name: 'Chat', exact: true }).click();
  await expect(sidebar.getByText('Chat history unavailable', { exact: true })).toBeVisible();
  await expect(projectNotice).toHaveCount(0);
  await sidebar.getByRole('link', { name: 'Approvals', exact: true }).click();
  await expect(sidebar.getByText('Chat history unavailable', { exact: true })).toHaveCount(0);
  await expect(projectNotice).toHaveCount(0);
});

for (const mobile of [false, true]) {
  test(`standalone Chat creates, streams, stops, reloads, moves to a project and keeps navigation connected (${mobile ? 'mobile' : 'desktop'})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(
      mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 },
    );
    await page.goto('/chat');
    await page.getByRole('button', { name: 'New chat', exact: true }).last().click();
    await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
    const url = page.url();
    await page.getByLabel('Model for next message').selectOption('fake-other');
    await page
      .getByLabel('Message', { exact: true })
      .fill('My first question <script>escaped</script>');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.locator('.chat-assistant')).toContainText('Local fake reply 🌍');
    await expect(page.locator('.chat-assistant')).toContainText('Saved');
    await expect(page.locator('.chat-transcript script')).toHaveCount(0);
    await page.getByLabel('Message', { exact: true }).fill('slow response please');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.locator('.chat-assistant').last()).toContainText('partial');
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(page.locator('.chat-assistant').last()).toContainText('interrupted');
    const partial = await page.locator('.chat-assistant').last().locator('p').textContent();
    await page.getByLabel('Message', { exact: true }).focus();
    await page.getByLabel('Message', { exact: true }).blur();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath('chat-desktop.png'), fullPage: true });
    await page.reload();
    await expect(page.getByLabel('Engine token')).toHaveCount(0);
    await expect(page.locator('.chat-assistant').last().locator('p')).toHaveText(partial ?? '');
    await expect(page.getByLabel('Model for next message')).toHaveValue('fake-other');
    const project = await page.request.post('/api/v1/projects', {
      data: { name: 'Chat evidence project', instructions: 'Use evidence only.' },
    });
    const { id: projectId } = await project.json();
    await expect(page.getByLabel('Move to project')).toContainText('Chat evidence project');
    await page.getByLabel('Move to project').selectOption(projectId);
    await page.getByRole('button', { name: 'Move chat', exact: true }).click();
    await expect(page.locator('.chat-workspace output.notice')).toContainText('Chat moved');
    await page
      .locator('.chat-heading')
      .getByRole('link', { name: 'Chat evidence project' })
      .click();
    await expect(page).toHaveURL(`/project/${projectId}`);
    await page.goBack();
    await expect(page).toHaveURL(url);
    await expect(page.getByLabel('Engine token')).toHaveCount(0);
    await expect(page.locator('.chat-assistant').last().locator('p')).toHaveText(partial ?? '');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.getByLabel('Message', { exact: true }).focus();
    await page.getByLabel('Message', { exact: true }).blur();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath('chat-mobile.png'), fullPage: true });
  });
}

test('unconfigured Chat explains engine setup and preserves transcript without creation controls', async ({
  page,
}, testInfo) => {
  await page.route('**/api/v1/chat/config', (route) =>
    route.fulfill({ json: { available: false, models: [] } }),
  );
  const headers = {};
  const created = await page.request.post('/api/v1/chat/conversations', {
    headers,
    data: { modelId: 'fake-model' },
  });
  const { id } = await created.json();
  const reply = await page.request.post(`/api/v1/chat/conversations/${id}/messages`, {
    headers,
    data: { content: 'Saved before config removal', modelId: 'fake-model' },
  });
  expect(reply.ok()).toBe(true);
  await page.goto(`/chat/${id}`);
  await expect(page.getByText('Chat provider not configured', { exact: true })).toBeVisible();
  await expect(page.locator('.chat-assistant')).toContainText('Local fake reply');
  await expect(page.getByLabel('Message', { exact: true })).toBeDisabled();
  await expect(page.getByLabel('Move to project')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Move chat', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  const before = await page.request.get(`/api/v1/chat/conversations/${id}`, { headers });
  expect((await before.json()).conversation.projectId).toBeNull();
  let moves = 0;
  page.on('request', (request) => {
    if (request.url().endsWith(`/conversations/${id}/project`)) moves++;
  });
  await page.locator('.chat-move').evaluate((form: HTMLFormElement) => form.requestSubmit());
  expect(moves).toBe(0);
  const after = await page.request.get(`/api/v1/chat/conversations/${id}`, { headers });
  expect((await after.json()).conversation.projectId).toBeNull();
  for (const button of await page.getByRole('button', { name: 'New chat', exact: true }).all())
    await expect(button).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('chat-unconfigured.png'), fullPage: true });
});

for (const destination of ['projects', 'conversation', 'away-and-back'] as const) {
  test(`pending chat creation respects intervening ${destination} navigation`, async ({ page }) => {
    const headers = {};
    const other = await page.request.post('/api/v1/chat/conversations', {
      headers,
      data: { modelId: 'fake-model' },
    });
    const otherChat = await other.json();
    const targetTitle = `Navigation target ${otherChat.id}`;
    if (destination === 'conversation') {
      const reply = await page.request.post(`/api/v1/chat/conversations/${otherChat.id}/messages`, {
        headers,
        data: { content: targetTitle, modelId: 'fake-model' },
      });
      expect(reply.ok()).toBe(true);
    }
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived = () => {};
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let createdId = '';
    await page.route('**/api/v1/chat/conversations', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const result = await route.fetch();
      createdId = (await result.json()).id;
      arrived();
      await gate;
      await route.fulfill({ response: result });
    });
    await page.goto('/chat');
    await expect(page.locator('.sidebar-chats button').first()).toBeVisible();
    const historyCount = await page.locator('.sidebar-chats button').count();
    await page.getByRole('button', { name: 'New chat', exact: true }).last().click();
    await started;
    if (destination === 'conversation') {
      await page
        .locator('.sidebar-chats')
        .getByRole('button', { name: targetTitle, exact: true })
        .click();
      await expect(page).toHaveURL(`/chat/${otherChat.id}`);
    } else {
      await page.getByRole('link', { name: 'Projects', exact: true }).click();
      await expect(page).toHaveURL('/project');
      if (destination === 'away-and-back') {
        await page.goBack();
        await expect(page).toHaveURL('/chat');
      }
    }
    const selected = page.url();
    release();
    // The history invalidation confirms the creation callback has finished.
    await expect
      .poll(() => page.locator('.sidebar-chats button').count())
      .toBeGreaterThan(historyCount);
    await expect(page).toHaveURL(selected);
    expect(createdId).not.toBe('');
  });
}

for (const outcome of ['completed', 'failed', 'interrupted'] as const) {
  test(`stream owns transcript through stale GET and announces ${outcome} without token reads`, async ({
    page,
  }) => {
    const id = randomUUID(),
      responseId = randomUUID(),
      userId = randomUUID();
    const timestamp = new Date().toISOString();
    const conversation = {
      id,
      title: 'Race regression',
      projectId: null,
      modelId: 'fake-model',
      activeResponseId: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const assistant = {
      id: responseId,
      conversationId: id,
      sequence: 2,
      role: 'assistant' as const,
      status: 'streaming' as const,
      content: '',
      modelId: 'fake-model',
      errorCode: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const user = {
      ...assistant,
      id: userId,
      sequence: 1,
      role: 'user' as const,
      status: 'complete' as const,
      content: 'Hi',
    };
    // A snapshot can already contain the pair by the time response.started is read.
    const snapshot: ChatTranscript = { conversation, messages: [user, assistant] };
    let gets = 0,
      posts = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived = () => {};
    const pendingGet = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let delivered = () => {};
    const staleDelivered = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    await page.route(`**/api/v1/chat/conversations/${id}`, async (route) => {
      gets++;
      if (gets === 2) {
        arrived();
        await gate;
      }
      await route.fulfill({ json: snapshot });
      if (gets === 2) delivered();
    });
    await page.goto(`/chat/${id}`);
    const status = page.getByRole('status', { name: 'Response status' });
    await expect(status).toHaveAttribute('aria-live', 'polite');
    await expect(status).toHaveAttribute('aria-atomic', 'true');
    await expect(status).toHaveText('');
    await page.getByLabel('Message', { exact: true }).fill('Hi');
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await pendingGet;
    const announcements: string[] = [];
    page.on('console', (message) => {
      if (message.text() === 'test-chat-post') posts++;
      if (message.text().startsWith('test-chat-status:')) announcements.push(message.text());
    });
    await status.evaluate((element) => {
      new MutationObserver(() => console.log(`test-chat-status:${element.textContent}`)).observe(
        element,
        { childList: true, characterData: true, subtree: true },
      );
    });
    const start: ChatEvent = {
      event: 'response.started',
      responseId,
      conversation: { ...conversation, activeResponseId: responseId },
      userMessage: user,
      assistantMessage: assistant,
    };
    await page.evaluate(
      ({ start, responseId }) => {
        const original = window.fetch;
        window.fetch = async (...args) => {
          if (!String(args[0]).endsWith('/messages')) return original(...args);
          console.log('test-chat-post');
          const body = new ReadableStream({
            start(controller) {
              const emit = (event: unknown) =>
                controller.enqueue(
                  new TextEncoder().encode(
                    `event: ${(event as { event: string }).event}\ndata: ${JSON.stringify(event)}\n\n`,
                  ),
                );
              emit(start);
              emit({ event: 'response.delta', responseId, text: 'Exact ' });
              window.addEventListener('test-chat-frame', (event) => {
                const frame = (event as CustomEvent).detail;
                emit(frame);
                if (frame.event !== 'response.delta') controller.close();
              });
            },
          });
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
        };
        const form = document.querySelector<HTMLFormElement>('.chat-composer');
        form?.requestSubmit();
        form?.requestSubmit();
      },
      { start, responseId },
    );
    await expect(status).toHaveText('Response started.');
    await expect(page.locator('.chat-assistant p')).toHaveText('Exact ');
    release();
    await staleDelivered;
    await page.evaluate(
      ({ responseId }) => {
        window.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(
          new CustomEvent('test-chat-frame', {
            detail: { event: 'response.delta', responseId, text: 'content' },
          }),
        );
      },
      { responseId },
    );
    await expect(page.locator('.chat-user')).toHaveCount(1);
    await expect(page.locator('.chat-assistant')).toHaveCount(1);
    await expect(page.locator('.chat-assistant p')).toHaveText('Exact content');
    await expect(status).toHaveText('Response started.');
    expect(announcements).toEqual(['test-chat-status:Response started.']);
    expect(gets).toBe(2);
    expect(posts).toBe(1);
    const terminal: ChatEvent = {
      event: outcome === 'failed' ? 'response.error' : `response.${outcome}`,
      responseId,
      message: {
        ...assistant,
        content: 'Exact content',
        status: outcome === 'completed' ? 'complete' : outcome,
        errorCode: outcome === 'failed' ? 'provider_unavailable' : null,
      },
    };
    snapshot.conversation.activeResponseId = null;
    snapshot.messages = [user, terminal.message];
    await page.evaluate(
      (terminal) =>
        window.dispatchEvent(
          new CustomEvent('test-chat-frame', {
            detail: terminal,
          }),
        ),
      terminal,
    );
    await expect(status).toContainText(
      outcome === 'completed' ? 'Response complete.' : `Response ${outcome}.`,
    );
    if (outcome === 'failed') await expect(status).toContainText('Check engine configuration');
    await expect.poll(() => announcements.length).toBe(2);
    await expect(
      page.locator('.chat-transcript [aria-live], .chat-transcript [role="status"]'),
    ).toHaveCount(0);
  });
}

test('late chat creation from an unmounted workspace cannot redirect a new workspace', async ({
  page,
}) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  await page.route('**/api/v1/chat/conversations', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const result = await route.fetch();
    arrived();
    await gate;
    await route.fulfill({ response: result });
  });
  await page.goto('/chat');
  await page.getByRole('button', { name: 'New chat', exact: true }).last().click();
  await started;
  await page.evaluate(() => {
    history.pushState(null, '', '/missing-view');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await page.getByRole('link', { name: 'Return to Projects', exact: true }).click();
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  release();
  await expect(
    page.getByRole('heading', { name: 'A place to think things through' }),
  ).toBeVisible();
  await expect(page).toHaveURL('/chat');
});

test('route changes and unmount abort a send without leaking deltas into another chat', async ({
  page,
}) => {
  await page.goto('/chat');
  await page.getByRole('button', { name: 'New chat', exact: true }).last().click();
  await page.getByLabel('Message', { exact: true }).fill('slow route cancellation');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('.chat-assistant')).toContainText('partial');
  const url = page.url();
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await page.goBack();
  await expect(page).toHaveURL(url);
  await expect(page.locator('.chat-assistant')).toContainText('interrupted');
  await page.getByLabel('Message', { exact: true }).fill('slow unmount');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('.chat-assistant').last()).toContainText('partial');
  await page.evaluate(() => {
    history.pushState(null, '', '/missing-view');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await page.goBack();
  await expect(page.locator('.chat-assistant').last()).toContainText('interrupted');
});
