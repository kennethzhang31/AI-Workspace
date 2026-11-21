import { expect, type Page, test } from '@playwright/test';
import type { WorkspaceState } from '../../packages/shared/src/index.js';

function first<T>(items: T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('expected at least one item');
  return item;
}

async function refresh(page: Page) {
  const details = page.locator('.engine-details');
  if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open)))
    await details.locator('summary').click();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.keyboard.press('Escape');
}

function workspace(): WorkspaceState {
  const createdAt = '2026-10-25T01:00:00Z';
  return {
    projects: [
      { id: 'p', name: 'Runtime project', path: null, instructions: 'Saved context', createdAt },
    ],
    sessions: [{ id: 's', projectId: 'p', title: 'Text session', createdAt }],
    runs: [],
    approvals: [],
    activity: [],
  };
}

test('managed task browser contract shows queued/output/confirmed Stop without interpreting output as HTML', async ({
  page,
}, testInfo) => {
  const state = workspace();
  let submitted = 0;
  let stopped = 0;
  await page.route('**/api/v1/runtime/config', (route) =>
    route.fulfill({
      json: { codex: { enabled: true, mode: 'text-only' }, claude: { enabled: false } },
    }),
  );
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/v1/managed-runs', async (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers().authorization).toBeUndefined();
    expect(route.request().postDataJSON()).toEqual({ sessionId: 's', prompt: 'Explain the plan' });
    submitted++;
    state.runs.push({
      id: 'r',
      sessionId: 's',
      runtime: 'codex',
      status: 'created',
      incarnationId: null,
      createdAt: '2026-10-25T01:01:00Z',
    });
    state.activity.push({
      id: 1,
      runId: 'r',
      type: 'run.managedQueued',
      data: {},
      createdAt: '2026-10-25T01:01:00Z',
    });
    await route.fulfill({ status: 201, json: state.runs[0] });
  });
  await page.route('**/api/v1/runs/r/cancel', async (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({});
    stopped++;
    const run = state.runs[0];
    if (!run) throw new Error('Expected run');
    run.status = 'cancelPending';
    await route.fulfill({ json: run });
  });
  await page.goto('/project/p/sessions/s');
  const start = page.getByRole('button', { name: 'Start Codex text task', exact: true });
  const prompt = page.getByLabel('Task for Codex', { exact: true });
  await expect(start).toBeEnabled();
  await expect(page.locator('.managed-tasks > summary')).toContainText('Managed tasks');
  await expect(prompt).toHaveAttribute('maxlength', '8000');
  await prompt.fill('  Explain the plan  ');
  await start.click();
  await expect(
    page.getByText('Queued · waiting for supervisor. Model has not started.', { exact: true }),
  ).toBeVisible();
  await expect(prompt).toHaveValue('');
  await expect(start).toBeDisabled();
  const run = state.runs[0];
  if (!run) throw new Error('Expected run');
  run.status = 'running';
  run.incarnationId = 'incarnation';
  const text = `<img src=x onerror="window.__runtimeOutputExecuted=true">\n${'long-runtime-output'.repeat(70)}`;
  state.activity.push({
    id: 2,
    runId: 'r',
    type: 'runner.progress',
    data: { data: { text } },
    createdAt: run.createdAt,
  });
  await refresh(page);
  const output = page.getByRole('region', { name: 'Codex output', exact: true });
  await expect(output).toHaveText(text);
  await expect(output.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => '__runtimeOutputExecuted' in window)).toBe(false);
  await page.getByRole('button', { name: 'Stop task', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Waiting for stop confirmation…', exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByText('Stop requested. Waiting for the runner to confirm termination.', {
      exact: true,
    }),
  ).toBeVisible();
  run.status = 'cancelled';
  await refresh(page);
  await expect(
    page.getByRole('button', { name: 'Waiting for stop confirmation…', exact: true }),
  ).toHaveCount(0);
  await expect(start).toBeEnabled();
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await output.focus();
  await expect(output).toBeFocused();
  await output.evaluate((element) => (element as HTMLElement).blur());
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('managed-task-mobile.png'), fullPage: true });
  expect(submitted).toBe(1);
  expect(stopped).toBe(1);
});

test('text task drafts stay with their session across navigation and polling', async ({ page }) => {
  const state = workspace();
  state.sessions.push({
    id: 'other',
    projectId: 'p',
    title: 'Other session',
    createdAt: '2026-10-25T01:00:00Z',
  });
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/v1/runtime/config', (route) =>
    route.fulfill({
      json: { codex: { enabled: true, mode: 'text-only' }, claude: { enabled: false } },
    }),
  );
  await page.goto('/project/p/sessions/s');
  const prompt = page.getByLabel('Task for Codex', { exact: true });
  await prompt.fill('First session draft');
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Other session', exact: true })
    .click();
  await expect(page).toHaveURL('/project/p/sessions/other');
  await expect(prompt).toHaveValue('');
  await prompt.fill('Other session draft');
  await page.goBack();
  await expect(prompt).toHaveValue('First session draft');
  await refresh(page);
  await expect(prompt).toHaveValue('First session draft');
  await page.goForward();
  await expect(prompt).toHaveValue('Other session draft');
});

test('missing runtime configuration hides task actions until an explicit Refresh succeeds', async ({
  page,
}) => {
  const state = workspace();
  let available = false;
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/v1/runtime/config', (route) =>
    available
      ? route.fulfill({
          json: { codex: { enabled: true, mode: 'text-only' }, claude: { enabled: false } },
        })
      : route.fulfill({ status: 503, json: { error: 'private-runtime-setting' } }),
  );
  await page.goto('/project/p/sessions/s');
  await expect(
    page.getByText('Runtime configuration unavailable. Use Engine details → Refresh to retry.', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Start Codex text task', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText('private-runtime-setting')).toHaveCount(0);
  available = true;
  await refresh(page);
  await expect(
    page.getByRole('button', { name: 'Start Codex text task', exact: true }),
  ).toBeEnabled();
});

for (const runtime of ['codex', 'claude'] as const) {
  test(`repository task selects ${runtime}, keeps scope visible and submits an explicit profile`, async ({
    page,
  }) => {
    const state = workspace();
    first(state.projects).path = '/srv/projects/sample';
    state.sessions.push({
      id: 'other',
      projectId: 'p',
      title: 'Other repo session',
      createdAt: '2026-10-25T01:00:00Z',
    });
    await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
    await page.route('**/api/v1/runtime/config', (route) =>
      route.fulfill({
        json: { codex: { enabled: true, mode: 'text-only' }, claude: { enabled: false } },
      }),
    );
    await page.route('**/api/v1/repository/config', (route) =>
      route.fulfill({ json: { enabled: true, runtimes: ['claude', 'codex'] } }),
    );
    let submitted = 0;
    await page.route('**/api/v1/managed-runs', async (route) => {
      expect(route.request().postDataJSON()).toEqual({
        sessionId: 's',
        prompt: 'Read and propose an edit',
        runtime,
        mode: 'repository',
      });
      expect(route.request().headers().authorization).toBeUndefined();
      submitted++;
      const run = {
        id: 'repo-run',
        sessionId: 's',
        runtime,
        status: 'created' as const,
        incarnationId: null,
        createdAt: '2026-10-25T01:00:00Z',
      };
      state.runs.push(run);
      state.activity.push({
        id: 1,
        runId: run.id,
        type: 'run.managedQueued',
        data: { mode: 'repository' },
        createdAt: run.createdAt,
      });
      await route.fulfill({ status: 201, json: run });
    });
    await page.goto('/project/p/sessions/s');
    await expect(page.getByLabel('Task mode', { exact: true })).toHaveValue('repository');
    await page.getByLabel('Agent runtime', { exact: true }).selectOption(runtime);
    const panel = page.locator('.managed-task-panel');
    await expect(panel).toContainText('/srv/projects/sample');
    await expect(panel).toContainText('Each exact file write waits for approval');
    await expect(panel).toContainText('No shell, web access, merge or push');
    await page
      .getByLabel('Repository task instructions', { exact: true })
      .fill('Read and propose an edit');
    await page.getByLabel('Task mode', { exact: true }).selectOption('text-only');
    await page
      .locator('.session-list')
      .getByRole('button', { name: 'Other repo session', exact: true })
      .click();
    await expect(page.getByLabel('Task mode', { exact: true })).toHaveValue('repository');
    await page.goBack();
    await expect(page.getByLabel('Task mode', { exact: true })).toHaveValue('text-only');
    await expect(page.getByLabel('Task for Codex', { exact: true })).toHaveValue(
      'Read and propose an edit',
    );
    await page.getByLabel('Task mode', { exact: true }).selectOption('repository');
    await expect(page.getByLabel('Agent runtime', { exact: true })).toHaveValue(runtime);
    await refresh(page);
    await expect(page.getByLabel('Agent runtime', { exact: true })).toHaveValue(runtime);
    await page.getByRole('button', { name: 'Start repository task', exact: true }).click();
    await expect(
      panel.getByRole('button', { name: 'Start repository task', exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByText('Queued · waiting for supervisor. Model has not started.', { exact: true }),
    ).toBeVisible();
    expect(submitted).toBe(1);
  });
}

test('repository write preview stays escaped and an uncertain apply never looks successful', async ({
  page,
}, testInfo) => {
  const state = workspace();
  first(state.projects).path = '/srv/projects/sample';
  const createdAt = '2026-10-25T01:00:00Z';
  state.runs.push({
    id: 'r',
    sessionId: 's',
    runtime: 'claude',
    status: 'running',
    incarnationId: 'inc',
    createdAt,
  });
  state.activity.push({
    id: 1,
    runId: 'r',
    type: 'run.managedQueued',
    data: { mode: 'repository' },
    createdAt,
  });
  state.approvals.push({
    id: 'a',
    runId: 'r',
    incarnationId: 'inc',
    requestId: 'write-1',
    fingerprint: 'f'.repeat(64),
    operation: {
      kind: 'repo.write',
      root: '/srv/projects/sample',
      path: 'src/page.ts',
      expectedSha256: 'a'.repeat(64),
      newSha256: 'b'.repeat(64),
      content: '<script>window.__writeExecuted=true</script>',
    },
    status: 'pending',
    consumedAt: null,
    expiresAt: '2099-01-01T00:00:00Z',
    createdAt,
  });
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/v1/runtime/config', (route) =>
    route.fulfill({
      json: { codex: { enabled: true, mode: 'text-only' }, claude: { enabled: false } },
    }),
  );
  await page.route('**/api/v1/repository/config', (route) =>
    route.fulfill({ json: { enabled: true, runtimes: ['claude', 'codex'] } }),
  );
  await page.route('**/api/v1/approvals/a/decision', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      runId: 'r',
      incarnationId: 'inc',
      fingerprint: 'f'.repeat(64),
      decision: 'approve',
    });
    first(state.approvals).status = 'approved';
    await route.fulfill({ json: state.approvals[0] });
  });
  await page.goto('/approvals');
  const preview = page.getByRole('region', { name: 'Repository write preview', exact: true });
  await expect(preview).toContainText('src/page.ts');
  await expect(preview).toContainText('<script>window.__writeExecuted=true</script>');
  await expect(preview.locator('script')).toHaveCount(0);
  expect(await page.evaluate(() => '__writeExecuted' in window)).toBe(false);
  await page.getByRole('button', { name: 'Approve exact request', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Approve exact request', exact: true }),
  ).toBeDisabled();
  first(state.runs).status = 'failed';
  state.activity.push({
    id: 2,
    runId: 'r',
    type: 'runner.progress',
    data: {
      data: {
        tool: 'repo_read',
        path: 'src/page.ts',
        status: 'read',
        content: 'PRIVATE_READ_DATA',
        text: 'PRIVATE_READ_DATA',
      },
    },
    createdAt,
  });
  state.activity.push({
    id: 3,
    runId: 'r',
    type: 'runner.failed',
    data: { data: { outcome: 'unknown' } },
    createdAt,
  });
  await page.goto('/project/p/sessions/s');
  await expect(
    page.getByText(
      'A repository operation has an unknown outcome. Inspect the file before starting another task; it will not be retried automatically.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByLabel('Repository tool activity', { exact: true })).toContainText(
    'repo_read',
  );
  await expect(page.getByText('PRIVATE_READ_DATA')).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({
    path: testInfo.outputPath('repository-task-mobile.png'),
    fullPage: true,
  });
});
