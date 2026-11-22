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

test('Chat shows a tool call as a collapsed row and the answer that follows it', async ({
  page,
}) => {
  await page.goto('/chat');
  await page.getByRole('button', { name: 'New chat', exact: true }).last().click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  await page.getByLabel('Message', { exact: true }).fill('what time is it?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const row = page.locator('.chat-assistant .chat-tool').first();
  await expect(row).toContainText('get_current_time');
  await expect(row).toContainText('Done');
  await expect(page.locator('.chat-assistant')).toContainText('The clock says it is now.');
  await expect(row).not.toHaveAttribute('open', '');
  await row.locator('summary').click();
  await expect(row.locator('pre').last()).toContainText('timeZone');
  await page.reload();
  await expect(page.locator('.chat-assistant .chat-tool')).toHaveCount(1);
});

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
    await expect(page.locator('.sidebar-chats .session-option').first()).toBeVisible();
    const historyCount = await page.locator('.sidebar-chats .session-option').count();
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
      .poll(() => page.locator('.sidebar-chats .session-option').count())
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
      thinking: '',
      tools: [],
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
    page.getByRole('heading', { name: 'Start a conversation', exact: true }),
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

test('Chat sends on Enter, adds a line on Shift+Enter, and styles Markdown replies', async ({
  page,
}, testInfo) => {
  await page.goto('/chat');
  await page.getByRole('button', { name: 'New chat', exact: true }).last().click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const id = page.url().split('/').pop();
  const input = page.getByLabel('Message', { exact: true });
  await input.press('Enter');
  await expect(page.locator('.chat-message')).toHaveCount(0);
  await input.pressSequentially('first line');
  await input.press('Shift+Enter');
  await input.pressSequentially('second line');
  await expect(input).toHaveValue('first line\nsecond line');
  await expect(page.locator('.chat-message')).toHaveCount(0);
  await input.press('Enter');
  await expect(page.locator('.chat-assistant')).toContainText('Saved');
  await expect(input).toHaveValue('');
  await expect(page.locator('.chat-user p')).toHaveText('first line\nsecond line');

  const markdown =
    '# Heading\n\nSome **bold** and *italic* and `code`.\n\nSecond paragraph.\n\n- one\n- two\n\n1. first\n\n```ts\nconst a = 1;\n```';
  await page.route(`**/api/v1/chat/conversations/${id}`, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const message of json.messages)
      if (message.role === 'assistant') message.content = markdown;
    await route.fulfill({ response, json });
  });
  await page.reload();
  const reply = page.locator('.chat-assistant .agent-message');
  await expect(reply.locator('strong')).toHaveText('bold');
  await expect(reply.locator('pre code')).toContainText('const a = 1;');
  await expect(reply.locator('p').nth(1)).toHaveCSS('margin-top', '12px');
  await expect(reply.locator('ul > li').first()).toHaveCSS('list-style-type', 'disc');
  await expect(reply.locator('ol > li').first()).toHaveCSS('list-style-type', 'decimal');
  await page.screenshot({ path: testInfo.outputPath('chat-markdown.png'), fullPage: true });
});

// Entry views centre their content, and the koi orbit, on the visible content area: right of the
// sidebar, below the top bar. Offsets are in CSS pixels.
const viewports = [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 375, height: 812 },
  { width: 1280, height: 600 },
];

async function visibleArea(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const sidebar = document.querySelector('.sidebar')?.getBoundingClientRect();
    const bar = document.querySelector('.connection-bar')?.getBoundingClientRect();
    const left =
      sidebar && sidebar.left <= 0.5 && sidebar.width < innerWidth * 0.5 ? sidebar.right : 0;
    const top = bar?.bottom ?? 0;
    return { left, top, width: innerWidth - left, height: innerHeight - top };
  });
}

async function orbitOffset(page: import('@playwright/test').Page) {
  const area = await visibleArea(page);
  const orbit = await page.evaluate(() => {
    const layer = document.querySelector<HTMLElement>('.pixel-field');
    const [x = Number.NaN, y = Number.NaN, rx = 0, ry = 0] = (layer?.dataset.orbit ?? '')
      .split(',')
      .map(Number);
    const box = layer?.getBoundingClientRect();
    // The orbit is in cells; the field says how many px a cell is.
    const pitch = Number(layer?.dataset.pitch);
    return {
      x: (box?.left ?? 0) + (x + 0.5) * pitch,
      y: (box?.top ?? 0) + (y + 0.5) * pitch,
      rx,
      ry,
    };
  });
  return {
    dx: orbit.x - (area.left + area.width / 2),
    dy: orbit.y - (area.top + area.height / 2),
  };
}

for (const size of viewports) {
  test(`chat entry views are centred, with the koi orbit, at ${size.width}x${size.height}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(size);
    await page.goto('/chat');
    const stage = page.locator('.chat-workspace[data-entry] .empty-stage');
    await expect(stage).toBeVisible();
    const check = async (content: import('@playwright/test').Locator, label: string) => {
      await page.waitForTimeout(1200);
      const area = await visibleArea(page);
      const box = await content.boundingBox();
      if (!box) throw new Error(`${label} has no box`);
      const offset = {
        dx: box.x + box.width / 2 - (area.left + area.width / 2),
        dy: box.y + box.height / 2 - (area.top + area.height / 2),
      };
      const orbit = await orbitOffset(page);
      testInfo.annotations.push({
        type: `${label} ${size.width}x${size.height}`,
        description: `content ${JSON.stringify(offset)} orbit ${JSON.stringify(orbit)}`,
      });
      // The content coincides with the orbit's centre within one 28px cell, whenever the heading
      // and the content fit in the area at once. In a short or narrow viewport they do not, and the
      // content then sits just under the heading instead (see below).
      // Centred, or else the content is stacked under the heading because centring it would need
      // more height than the area has (2 x the space above it + its own height).
      const crowded = area.height < 2 * (box.y - area.top) + box.height - 2;
      expect(Math.abs(offset.dx)).toBeLessThanOrEqual(28);
      if (!crowded) expect(Math.abs(offset.dy)).toBeLessThanOrEqual(28);
      testInfo.annotations.push({ type: `${label} crowded`, description: String(crowded) });
      expect(Math.abs(orbit.dx)).toBeLessThanOrEqual(1);
      expect(Math.abs(orbit.dy)).toBeLessThanOrEqual(1);
      expect(box.y).toBeGreaterThanOrEqual(area.top);
      expect(box.y + box.height).toBeLessThanOrEqual(size.height + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    };
    await check(stage, 'no-id');
    // The page title stays above the content.
    const title = await page.locator('.page-title, .chat-heading').first().boundingBox();
    const stageBox = await stage.boundingBox();
    if (title && stageBox) expect(title.y + title.height).toBeLessThanOrEqual(stageBox.y + 0.5);

    const created = await page.request.post('/api/v1/chat/conversations', {
      headers: {},
      data: { modelId: 'fake-model' },
    });
    const { id } = await created.json();
    await page.goto(`/chat/${id}`);
    const composer = page.locator('.chat-workspace[data-entry] .chat-composer');
    await expect(composer).toBeVisible();
    await check(composer, 'empty-chat');
    const heading = await page.locator('.chat-heading').first().boundingBox();
    const composerBox = await composer.boundingBox();
    if (heading && composerBox) {
      expect(heading.y + heading.height).toBeLessThanOrEqual(composerBox.y + 0.5);
    }
  });
}

test('the koi orbit stays centred on the visible area when the sidebar collapses', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.waitForTimeout(1200);
  const before = await orbitOffset(page);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  // The orbit glides to its new centre, then lands on it exactly.
  await expect
    .poll(async () => Math.abs((await orbitOffset(page)).dx), { timeout: 8000 })
    .toBeLessThanOrEqual(1);
  await page.waitForTimeout(800);
  const after = await orbitOffset(page);
  const area = await visibleArea(page);
  testInfo.annotations.push({
    type: 'collapse',
    description: `before ${JSON.stringify(before)} after ${JSON.stringify(after)} area ${JSON.stringify(area)}`,
  });
  expect(area.left).toBe(60);
  expect(Math.abs(before.dx)).toBeLessThanOrEqual(1);
  expect(Math.abs(before.dy)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.dx)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.dy)).toBeLessThanOrEqual(1);
});

test('the koi keep one path across pages and over time', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const orbit = () => page.locator('.pixel-field').getAttribute('data-orbit');
  await page.goto('/');
  await expect.poll(orbit).not.toBeNull();
  const home = await orbit();
  await page.getByRole('link', { name: 'Chat', exact: true }).first().click();
  await expect(page).toHaveURL(/\/chat$/);
  // Longer than the text measurement and the orbit's easing, so a change would have shown by now.
  await page.waitForTimeout(1500);
  expect(await orbit()).toBe(home);
  await page.goBack();
  await page.waitForTimeout(1500);
  expect(await orbit()).toBe(home);
});
