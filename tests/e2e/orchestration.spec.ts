import { expect, type Page, test } from '@playwright/test';

const now = '2026-10-26T10:00:00.000Z';
const CODEX = 'codex';
const CLAUDE = 'claude-code';
const listing = (
  id: string,
  name: string,
  runtime: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  name,
  description: '',
  runtime,
  model: '',
  effort: '',
  sha256: id.padEnd(64, '0').replace(/[^a-f0-9]/g, 'a'),
  status: 'ok',
  error: null,
  usedBy: 0,
  createdAt: now,
  updatedAt: now,
  ...extra,
});
const configs = [
  listing(CLAUDE, 'Claude Code · default model', 'claude', { usedBy: 1 }),
  listing(CODEX, 'Codex · default model', 'codex', { description: 'Implements one change.' }),
];
const project = { id: 'p', name: 'Repo', path: '/srv/repo', instructions: '', createdAt: now };
const agentSession = (sessionId: string, role: string, extra: Record<string, unknown> = {}) => ({
  sessionId,
  role,
  configId: role === 'coordinator' ? CLAUDE : CODEX,
  worktree: null,
  orchestration: null,
  runtime: role === 'coordinator' ? 'claude' : 'codex',
  permission: 'ask',
  threadId: 't',
  model: null,
  status: 'idle',
  activeTurnId: null,
  lastError: null,
  updatedAt: now,
  ...extra,
});
const teamSnapshot = {
  workerConfigIds: [CODEX],
  defaultWorkerConfigId: CODEX,
  permission: 'ask',
  maxActiveWorkers: 3,
  maxTasks: 8,
  maxTurnsPerTask: 20,
};
/** The coordinator's tasks live behind Expand on its team in Session details. */
async function openSessionTeam(page: Page, view: 'Diagram' | 'List' = 'List') {
  await page
    .getByRole('complementary', { name: 'Session details' })
    .getByRole('button', { name: 'Expand' })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Session team' });
  if (view === 'List') await dialog.getByRole('tab', { name: 'List' }).click();
  return dialog;
}
const task = (status: string, extra: Record<string, unknown> = {}) => ({
  id: 'task-1',
  coordinatorSessionId: 'coord',
  workerSessionId: 'worker',
  configId: CODEX,
  title: 'Add changelog',
  spec: 'Create CHANGELOG.md',
  status,
  outcome: null,
  summary: null,
  files: [],
  turns: 1,
  cancelRequested: false,
  createdAt: now,
  updatedAt: now,
  reportedAt: null,
  lastMessage: { kind: 'status', body: "Waiting for the person's approval.", createdAt: now },
  openQuestion: null,
  ...extra,
});
const approval = {
  id: 'approval-1',
  sessionId: 'worker',
  turnId: 'turn',
  sequence: 2,
  kind: 'approval',
  status: 'pending',
  text: 'Run a command',
  detail: 'touch CHANGELOG.md',
  data: { action: 'command' },
  createdAt: now,
  updatedAt: now,
};

async function mock(page: Page, options: { tasks?: unknown[]; agents?: unknown[] } = {}) {
  let decided: unknown = null;
  let currentTask = task('awaiting');
  const state = () => ({
    projects: [project],
    sessions: [
      {
        id: 'coord',
        projectId: 'p',
        title: 'Ship a changelog',
        createdAt: now,
        parentSessionId: null,
      },
      {
        id: 'worker',
        projectId: 'p',
        title: 'Add changelog',
        createdAt: now,
        parentSessionId: 'coord',
      },
    ],
    runs: [],
    approvals: [],
    activity: [],
    agents: [
      {
        sessionId: 'coord',
        role: 'coordinator',
        runtime: 'claude',
        status: 'idle',
        pendingApprovals: 0,
        turns: 1,
        lastActivityAt: now,
        lastError: null,
      },
      {
        sessionId: 'worker',
        role: 'worker',
        runtime: 'codex',
        status: decided ? 'running' : 'awaiting',
        pendingApprovals: decided ? 0 : 1,
        turns: 1,
        lastActivityAt: now,
        lastError: null,
      },
    ],
    agentConfigs: options.agents ?? configs,
    projectAgentSettings: [],
    tasks: options.tasks ?? [currentTask],
  });
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state() }));
  await page.route('**/api/v1/agent/runtimes', (route) =>
    route.fulfill({
      json: {
        runtimes: [
          { runtime: 'codex', available: true, version: '1', detail: 'Signed in' },
          { runtime: 'claude', available: true, version: '2', detail: 'Signed in' },
        ],
      },
    }),
  );
  // Model lists as the runtimes report them; the real ones are never asked in tests.
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  const model = (id: string, label: string, extra: object = {}) => ({
    id,
    label,
    description: '',
    resolves: null,
    efforts,
    defaultEffort: null,
    ...extra,
  });
  await page.route('**/api/v1/agent/runtimes/*/models*', (route) => {
    const runtime = new URL(route.request().url()).pathname.split('/').at(-2);
    return route.fulfill({
      json:
        runtime === 'claude'
          ? {
              runtime,
              source: 'runtime',
              defaultModel: 'claude-opus-5-5',
              models: [
                model('opus', 'Opus 5.5', { resolves: 'claude-opus-5-5' }),
                model('claude-opus-5-5', 'Opus 5.5'),
                model('claude-haiku-4-5', 'Haiku 4.5', { efforts: [] }),
              ],
              error: null,
              fetchedAt: now,
            }
          : {
              runtime,
              source: 'runtime',
              defaultModel: 'gpt-x',
              models: [
                model('gpt-x', 'GPT X', { efforts: ['low', 'medium'], defaultEffort: 'low' }),
              ],
              error: null,
              fetchedAt: now,
            },
    });
  });
  const snapshot = (id: string) => ({
    type: 'snapshot',
    session:
      id === 'coord'
        ? agentSession('coord', 'coordinator', { orchestration: teamSnapshot })
        : agentSession('worker', 'worker', {
            worktree: {
              path: '/data/worktrees/worker',
              branch: 'ai/worker00',
              baseRevision: 'abc123def4567890',
              status: 'active',
            },
          }),
    items: [
      {
        id: `${id}-u`,
        sessionId: id,
        turnId: 'turn',
        sequence: 1,
        kind: 'user',
        status: 'complete',
        text: id === 'coord' ? 'Ship a changelog' : 'Task from your coordinator: Add changelog',
        detail: null,
        // The coordinator's brief to a worker is written with this origin.
        data: id === 'coord' ? {} : { origin: 'coordinator' },
        createdAt: now,
        updatedAt: now,
      },
    ],
  });
  for (const id of ['coord', 'worker']) {
    await page.route(`**/api/v1/sessions/${id}/agent/events`, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        body: `event: agent\ndata: ${JSON.stringify(snapshot(id))}\n\n`,
      }),
    );
    await page.route(`**/api/v1/sessions/${id}/agent`, (route) =>
      route.fulfill({ json: snapshot(id) }),
    );
  }
  await page.route('**/api/v1/sessions/coord/needs', (route) =>
    route.fulfill({
      json: {
        items: decided
          ? []
          : [
              {
                kind: 'approval',
                sessionId: 'worker',
                sessionTitle: 'Add changelog',
                item: approval,
              },
            ],
      },
    }),
  );
  await page.route('**/api/v1/projects/p/needs', (route) =>
    route.fulfill({
      json: {
        items: decided
          ? []
          : [
              {
                kind: 'approval',
                sessionId: 'worker',
                sessionTitle: 'Add changelog',
                item: approval,
              },
            ],
      },
    }),
  );
  await page.route('**/api/v1/sessions/worker/agent/approvals/approval-1', async (route) => {
    decided = route.request().postDataJSON();
    currentTask = task('running', {
      lastMessage: { kind: 'status', body: 'Working', createdAt: now },
    });
    await route.fulfill({ json: { item: { ...approval, status: 'approved' } } });
  });
  await page.route('**/api/v1/sessions/worker/diff', (route) =>
    route.fulfill({
      json: {
        branch: 'ai/worker00',
        baseRevision: 'abc123def4567890',
        worktreePath: '/data/worktrees/worker',
        status: 'active',
        stat: ' CHANGELOG.md | 1 +',
        diff: 'diff --git a/CHANGELOG.md b/CHANGELOG.md\n+# Changes',
        untracked: [],
        truncated: false,
        mergeCommands: ['git -C /srv/repo merge --no-ff ai/worker00'],
      },
    }),
  );
  return { decided: () => decided };
}

for (const viewport of [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'phone', width: 375, height: 812 },
]) {
  test(`coordinator view shows task cards and a Needs-you approval decided by the person (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const api = await mock(page);
    await page.goto('/project/p/sessions/coord');
    // The expanded team opens on the diagram: the worker's task is a moon marked for approval.
    const dialog = await openSessionTeam(page, 'Diagram');
    await expect(dialog.getByRole('group', { name: 'Layout' })).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Task: Add changelog, Waiting for your approval' }),
    ).toBeVisible();
    await dialog.getByRole('tab', { name: 'List' }).click();
    const board = dialog.getByRole('region', { name: 'Tasks' });
    await expect(board.getByText('Add changelog')).toBeVisible();
    await expect(board.getByText('Waiting for your approval')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close session team' }).click();
    const needs = page.getByRole('region', { name: 'Needs you' });
    await expect(needs.getByText('touch CHANGELOG.md')).toBeVisible();
    // The composer shows the coordinator's fixed config instead of runtime and permission choices.
    await expect(page.getByText('Coordinator · Claude Code · default model')).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Permissions' })).toHaveCount(0);
    // No horizontal page scroll at phone width.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await needs.getByRole('button', { name: 'Approve' }).click();
    await expect.poll(api.decided).toEqual({ decision: 'approve' });
    await expect(page.getByRole('region', { name: 'Needs you' })).toHaveCount(0);
    await openSessionTeam(page);
    await expect(board.getByText(/^Working · /)).toBeVisible();

    // The diff link opens the worker with its read-only changes and manual merge commands.
    await board.getByRole('button', { name: 'Review the diff for Add changelog' }).click();
    await expect(page).toHaveURL(/\/sessions\/worker$/);
    await expect(page.getByText('git -C /srv/repo merge --no-ff ai/worker00')).toBeVisible();
    await expect(page.getByText('Worker for')).toBeVisible();
    await expect(page.getByRole('button', { name: /merge/i })).toHaveCount(0);
  });
}

for (const viewport of [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'phone', width: 375, height: 812 },
]) {
  test(`parallel workers show three task cards with their shared files (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const parallel = [
      task('running', { id: 'task-1', title: 'Parser', baseRevision: 'abc123def4567890' }),
      task('running', {
        id: 'task-2',
        workerSessionId: 'worker-2',
        title: 'Formatter',
        baseRevision: 'abc123def4567890',
      }),
      task('completed', {
        id: 'task-3',
        workerSessionId: 'worker-3',
        title: 'Docs',
        outcome: 'succeeded',
        summary: 'Documented the parser',
        baseRevision: 'fedcba9876543210',
      }),
    ];
    await mock(page, { tasks: parallel });
    await page.route('**/api/v1/sessions/coord/overlaps', (route) =>
      route.fulfill({
        json: {
          overlaps: [
            {
              file: 'src/parse.ts',
              tasks: [
                { taskId: 'task-1', title: 'Parser', workerSessionId: 'worker' },
                { taskId: 'task-2', title: 'Formatter', workerSessionId: 'worker-2' },
              ],
            },
          ],
        },
      }),
    );
    await page.goto('/project/p/sessions/coord');
    const board = (await openSessionTeam(page)).getByRole('region', { name: 'Tasks' });
    await expect(board.locator('.task-card')).toHaveCount(3);
    const cards = board.locator('.task-card');
    await expect(cards.nth(0).getByText('Also changed by another task')).toBeVisible();
    await expect(cards.nth(1).getByText('src/parse.ts')).toBeVisible();
    await expect(cards.nth(2).getByText('Also changed by another task')).toHaveCount(0);
    await expect(cards.nth(2).getByText(/from fedcba9/)).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });
}

test('sidebar nests worker sessions under their coordinator', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page);
  await page.goto('/project/p');
  const list = page.getByRole('region', { name: 'Repo sessions' });
  // Only sessions are listed; the team lives inside each coordinated session.
  await expect(list.getByText('Team', { exact: true })).toHaveCount(0);
  const options = list.locator('.session-option');
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toHaveText(/Ship a changelog/);
  await expect(options.nth(1)).toHaveClass(/nested/);
  await expect(options.nth(1)).toHaveText(/Worker: Add changelog/);
  // The project overview lists the same approval in its Needs-you list.
  await expect(
    page.getByRole('region', { name: 'Needs you' }).getByText('touch CHANGELOG.md'),
  ).toBeVisible();
});

test('session details summarise the session team and the editor saves the default team', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page);
  let saved: unknown = null;
  await page.route('**/api/v1/projects/p/agent-settings', async (route) => {
    saved = route.request().postDataJSON();
    await route.fulfill({ json: { projectId: 'p', ...(saved as object), updatedAt: now } });
  });
  // The overview no longer carries a team card.
  await page.goto('/project/p');
  await expect(page.getByRole('region', { name: 'Team' })).toHaveCount(0);
  // The coordinator's details show its own team with the task waiting for approval.
  await page.goto('/project/p/sessions/coord');
  const card = page
    .getByRole('complementary', { name: 'Session details' })
    .getByRole('region', { name: 'Team' });
  await expect(card.getByText('1 needs you', { exact: true })).toBeVisible();
  await expect(
    card.getByRole('button', { name: 'Add changelog, Waiting for your approval' }),
  ).toBeVisible();
  // Project settings open the visual editor for the default team.
  await page.goto('/project/p');
  await page.getByRole('main').getByLabel('Project actions').click();
  await page.getByRole('button', { name: 'Project settings' }).click();
  await page.getByRole('button', { name: 'Open visual editor' }).click();
  await expect(page).toHaveURL('/project/p/team');
  // Solar is the default layout; Lanes lists the library with add buttons.
  await expect(page.getByRole('button', { name: 'Coordinator (built in)' })).toBeVisible();
  await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Lanes' }).click();
  await page
    .getByRole('region', { name: 'Agent library' })
    .getByRole('button', { name: 'Add as worker' })
    .first()
    .click();
  await page.getByRole('button', { name: 'Save team' }).click();
  await expect(page.getByText('Team saved.')).toBeVisible();
  expect(saved).toMatchObject({ workers: [{ configId: CLAUDE, note: '' }] });
  // The chosen layout is remembered.
  await page.reload();
  await expect(
    page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'Lanes' }),
  ).toHaveAttribute('aria-pressed', 'true');
});

test('project settings save the team from the library', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page);
  let saved: unknown = null;
  await page.route('**/api/v1/projects/p/agent-settings', async (route) => {
    saved = route.request().postDataJSON();
    await route.fulfill({ json: { projectId: 'p', ...(saved as object), updatedAt: now } });
  });
  await page.goto('/project/p');
  await page.getByRole('main').getByLabel('Project actions').click();
  await page.getByRole('button', { name: 'Project settings' }).click();
  const form = page.getByRole('form', { name: 'Team' });
  await form.getByLabel('Coordinator instructions').fill('Plan small tasks');
  await form.getByLabel('Agent to add').selectOption(CODEX);
  await form.getByRole('button', { name: 'Add worker' }).click();
  await form.getByLabel('Agent to add').selectOption(CLAUDE);
  await form.getByRole('button', { name: 'Add worker' }).click();
  await form.getByRole('button', { name: 'Make default' }).click();
  await form.getByLabel('Note for Codex · default model').fill('Also check migrations');
  await form
    .getByRole('button', { name: 'Remove Claude Code · default model from the team' })
    .click();
  await form.getByLabel('Agent to add').selectOption(CLAUDE);
  await form.getByRole('button', { name: 'Add worker' }).click();
  await form.getByLabel('Worker permission').selectOption('auto');
  await form.getByLabel('Tasks per coordinator').fill('4');
  await form.getByRole('button', { name: 'Save team' }).click();
  await expect(form.getByText('Team saved.')).toBeVisible();
  expect(saved).toMatchObject({
    instructions: 'Plan small tasks',
    workers: [
      { configId: CODEX, note: 'Also check migrations' },
      { configId: CLAUDE, note: '' },
    ],
    defaultWorkerConfigId: CODEX,
    permission: 'auto',
    maxActiveWorkers: 3,
    maxTasks: 4,
    maxTurnsPerTask: 20,
  });
  await form.getByRole('button', { name: 'Manage agents' }).click();
  await expect(page).toHaveURL(/\/agents$/);
});

for (const viewport of [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'phone', width: 375, height: 812 },
]) {
  test(`agents page adds, edits and removes library agents (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const agents = [
      ...configs,
      listing('broken', 'Broken', 'claude', {
        status: 'invalid',
        error: 'Unknown field: tools',
      }),
    ];
    await mock(page, { agents });
    const requests: { url: string; body: unknown }[] = [];
    await page.route('**/api/v1/agents', async (route) => {
      requests.push({ url: 'create', body: route.request().postDataJSON() });
      await route.fulfill({
        status: 201,
        json: { ...listing('reviewer', 'Reviewer', 'claude'), prompt: 'Review' },
      });
    });
    await page.route(`**/api/v1/agents/${CODEX}`, async (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({
          json: { ...configs[1], prompt: 'Implement exactly the task.', usedBy: undefined },
        });
      requests.push({ url: 'update', body: route.request().postDataJSON() });
      return route.fulfill({
        status: 409,
        json: { error: 'The agent file changed on disk since you opened it; it has been reloaded' },
      });
    });
    await page.route(`**/api/v1/agents/${CLAUDE}`, (route) =>
      route.fulfill({ json: { ...configs[0], prompt: '', usedBy: undefined } }),
    );
    await page.route(`**/api/v1/agents/${CLAUDE}/delete`, (route) =>
      route.fulfill({
        status: 409,
        json: { error: 'Remove this agent from the team of Repo first' },
      }),
    );
    await page.goto('/agents');
    const library = page.getByRole('region', { name: 'Agents' });
    await expect(library.locator('.agent-card')).toHaveCount(4);
    await expect(library.getByText('Implements one change.')).toBeVisible();
    await expect(library.getByText('Used by 1 project')).toBeVisible();
    await expect(library.locator('.agent-card.invalid')).toContainText('Unknown field: tools');
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);

    await library.getByRole('button', { name: 'Add agent' }).click();
    const add = page.getByRole('form', { name: 'Add agent' });
    await add.getByLabel('Name').fill('Reviewer');
    await add.getByLabel('Description').fill('Reviews diffs');
    const modelSelect = add.getByRole('combobox', { name: /^Model/ });
    await expect(modelSelect.locator('option').first()).toHaveText('Runtime default (Opus 5.5)');
    // A model that takes no effort setting disables the effort choice.
    await modelSelect.selectOption('claude-haiku-4-5');
    await expect(add.getByLabel('Effort')).toBeDisabled();
    // Any model ID can still be typed.
    await modelSelect.selectOption({ label: 'Custom model ID…' });
    await add.getByRole('textbox', { name: 'Model ID' }).fill('claude-next-preview');
    await expect(add.getByText("doesn't list “claude-next-preview”")).toBeVisible();
    await modelSelect.selectOption('claude-opus-5-5');
    await add.getByLabel('Effort').selectOption('high');
    await add.getByLabel('Prompt').fill('Review');
    await add.getByRole('button', { name: 'Add agent' }).click();
    await expect
      .poll(() => requests.at(-1))
      .toEqual({
        url: 'create',
        body: {
          name: 'Reviewer',
          description: 'Reviews diffs',
          runtime: 'claude',
          model: 'claude-opus-5-5',
          effort: 'high',
          prompt: 'Review',
        },
      });
    await expect(page.getByRole('form', { name: 'Add agent' })).toHaveCount(0);

    // Editing loads the prompt and sends the hash it was loaded from; a conflict reloads.
    await library.getByRole('button', { name: 'Edit Codex · default model' }).click();
    const edit = page.getByRole('form', { name: 'Edit agent' });
    await expect(edit.getByLabel('Prompt')).toHaveValue('Implement exactly the task.');
    await edit.getByLabel('Prompt').fill('Changed');
    await edit.getByRole('button', { name: 'Save agent' }).click();
    await expect(edit.getByText('changed on disk')).toBeVisible();
    expect(requests.at(-1)).toMatchObject({
      url: 'update',
      body: { prompt: 'Changed', sha256: configs[1]?.sha256 },
    });
    await page.keyboard.press('Escape');

    // Removing asks first and reports a team that still uses the agent.
    await library.getByRole('button', { name: 'Edit Claude Code · default model' }).click();
    const remove = page.getByRole('form', { name: 'Edit agent' });
    await remove.getByRole('button', { name: 'Remove' }).click();
    await remove.getByRole('button', { name: 'Remove' }).click();
    await expect(remove.getByRole('alert')).toContainText('team of Repo');
  });
}

test('multi-agent starts from the composer with only workers and permission', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page);
  let body: unknown = null;
  await page.route('**/api/v1/projects/p/coordinated-sessions', async (route) => {
    body = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      json: {
        session: { id: 'coord', projectId: 'p', title: 'Ship a changelog', createdAt: now },
        agent: agentSession('coord', 'coordinator', { orchestration: teamSnapshot }),
      },
    });
  });
  await page.goto('/project/p');
  await page.getByRole('radio', { name: 'Multi-agent' }).check();
  // No setup dialog: the worker picker and permission sit in the composer.
  await page.getByText(/^All workers \(2\)/).click();
  await page.getByRole('checkbox', { name: /Claude Code/ }).uncheck();
  const input = page.getByRole('textbox', { name: 'Start a new session' });
  await input.fill('Ship a changelog');
  await input.press('Enter');
  await expect
    .poll(() => body)
    .toEqual({
      text: 'Ship a changelog',
      workerConfigIds: [CODEX],
      permission: 'ask',
    });
  await expect(page).toHaveURL(/\/sessions\/coord$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
