import { expect, test } from '@playwright/test';

const project = {
  id: 'p1',
  name: 'Lab',
  path: '/srv/lab',
  instructions: '',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const skills = [
  {
    id: 'a'.repeat(64),
    name: 'deploy',
    description: 'Ships the staging build.',
    runtime: 'codex',
    scope: 'personal',
    path: '/home/u/.agents/skills/deploy/SKILL.md',
    contentHash: 'b'.repeat(64),
    status: 'ok',
    error: null,
    ambiguous: false,
  },
  {
    id: 'c'.repeat(64),
    name: 'broken',
    description: '',
    runtime: 'claude',
    scope: 'personal',
    path: '/home/u/.claude/skills/broken/SKILL.md',
    contentHash: 'd'.repeat(64),
    status: 'invalid',
    error: 'Missing description in the frontmatter',
    ambiguous: false,
  },
];

test('skills page lists, filters and reads SKILL.md with no install or edit controls', async ({
  page,
}) => {
  // Registered first so that anything not mocked below is refused, never sent to the engine.
  await page.route('**/api/v1/**', (route) =>
    route.fulfill({ status: 404, json: { error: 'Not mocked in this test' } }),
  );
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({
      json: { projects: [project], sessions: [], runs: [], approvals: [], activity: [] },
    }),
  );
  await page.route('**/api/v1/skills', (route) => route.fulfill({ json: { skills } }));
  await page.route('**/api/v1/skills/*', (route) =>
    route.fulfill({
      json: {
        skill: {
          ...skills[0],
          body: '# deploy\n\nRun <b>the</b> staging script.',
        },
      },
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/skills');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Skills');
  await expect(page.getByRole('button', { name: /^deploy/ })).toBeVisible();
  await expect(page.getByText('Missing description in the frontmatter')).toBeVisible();

  await page.getByRole('button', { name: 'Codex', exact: true }).click();
  await expect(page.getByRole('button', { name: /^broken/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'All', exact: true }).click();

  await page.getByRole('button', { name: /^deploy/ }).click();
  const body = page.locator('pre.skill-body');
  await expect(body).toContainText('Run <b>the</b> staging script.');
  // Shown as written: the markup in the file is text, not an element.
  await expect(page.locator('pre.skill-body b')).toHaveCount(0);

  await expect(page.getByRole('button', { name: /install|edit|delete|remove/i })).toHaveCount(0);
  // Phone width: one column, no horizontal page scroll.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

const session = {
  sessionId: 's1',
  role: 'single',
  configId: null,
  agent: null,
  worktree: null,
  orchestration: null,
  runtime: 'codex',
  permission: 'ask',
  threadId: null,
  model: null,
  status: 'idle',
  activeTurnId: null,
  lastError: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
};
// IDs and hashes are 64 hex characters, as the engine issues them; `digit` makes them recognisable.
const pickable = (name: string, runtime: 'codex' | 'claude', digit: string) => ({
  id: digit.repeat(64),
  name,
  description: `${name} for ${runtime}.`,
  runtime,
  scope: 'personal',
  path: `/home/u/skills/${name}/SKILL.md`,
  contentHash: digit.repeat(64),
  status: 'ok',
  error: null,
  ambiguous: false,
});

test('the picker opens on /, filters, selects from the keyboard, and sends the picked skill', async ({
  page,
}) => {
  await page.route('**/api/v1/**', (route) =>
    route.fulfill({ status: 404, json: { error: 'Not mocked in this test' } }),
  );
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({
      json: {
        projects: [project],
        sessions: [
          {
            id: 's1',
            projectId: 'p1',
            title: 'Build it',
            createdAt: '2026-01-01T00:00:00.000Z',
            parentSessionId: null,
          },
        ],
        runs: [],
        approvals: [],
        activity: [],
        agentConfigs: [],
      },
    }),
  );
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
  await page.route('**/api/v1/sessions/s1/agent/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: `event: agent\ndata: ${JSON.stringify({ type: 'snapshot', session, items: [] })}\n\n`,
    }),
  );
  // The stream ends after one frame, so the page also reads the snapshot; both say the same.
  await page.route('**/api/v1/sessions/s1/agent', (route) =>
    route.fulfill({ json: { session, items: [] } }),
  );
  const list = [
    pickable('deploy', 'codex', 'a'),
    pickable('pre-deploy', 'codex', 'b'),
    pickable('slides', 'codex', 'c'),
    pickable('claude-only', 'claude', 'd'),
  ];
  // A session's list comes from the session's folder; the picker asks for it by session.
  await page.route(
    (url) => url.pathname === '/api/v1/skills' && url.searchParams.get('sessionId') === 's1',
    (route) => route.fulfill({ json: { skills: list } }),
  );
  const sent: unknown[] = [];
  let answer = 0;
  await page.route('**/api/v1/sessions/s1/agent/messages', (route) => {
    sent.push(route.request().postDataJSON());
    answer += 1;
    // 1: the picked skill changed (a refusal with the skill code). 2: the session is busy, which
    // is not a pick problem. 3 on: accepted.
    if (answer === 1)
      return route.fulfill({
        status: 409,
        json: { error: 'This skill changed since you picked it. Select it again.', code: 'skill' },
      });
    if (answer === 2)
      return route.fulfill({ status: 409, json: { error: 'This session is already working' } });
    return route.fulfill({ status: 202, json: { session, item: null, title: null } });
  });

  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto('/project/p1/sessions/s1');
  const composer = page.locator('#composer-s1');
  await expect(composer).toBeVisible();

  // Typing / into an empty draft opens the list, which holds this runtime's skills only.
  await composer.click();
  await composer.pressSequentially('/');
  const listbox = page.getByRole('listbox', { name: 'Skills' });
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole('option')).toHaveCount(3);
  await expect(listbox).not.toContainText('claude-only');

  // Filtering keeps names that start with the query first.
  await composer.pressSequentially('dep');
  await expect(listbox.getByRole('option')).toHaveCount(2);
  await expect(listbox.getByRole('option').first()).toContainText('deploy');
  await expect(composer).toHaveAttribute('aria-expanded', 'true');

  // Down moves the highlight, and Enter picks it; the typed /query goes away.
  await composer.press('ArrowDown');
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
  await expect(page.locator('.skill-chip')).toHaveText(/\/pre-deploy/);
  await expect(page.getByRole('button', { name: 'Remove skill pre-deploy' })).toBeVisible();

  // With the chip and no text, the composer says what to add and cannot send.
  await expect(page.getByText('Type your message after /pre-deploy.')).toBeVisible();

  // The first send is refused as changed: the chip goes, the draft stays, and the list offers
  // "Pick again", which reopens the list over the same text.
  await composer.pressSequentially('Ship it');
  await composer.press('Enter');
  await expect(page.getByText('This skill changed since you picked it')).toBeVisible();
  await expect(page.locator('.skill-chip')).toHaveCount(0);
  await expect(composer).toHaveValue('Ship it');
  await page.getByRole('button', { name: 'Pick again' }).click();
  await expect(listbox).toBeVisible();
  await composer.press('Enter');
  await expect(page.locator('.skill-chip')).toHaveText(/\/deploy/);
  await expect(composer).toHaveValue('Ship it');

  // A busy session refuses the send, and the chip stays: nothing about the pick was wrong.
  await composer.press('Enter');
  await expect(page.getByText('This session is already working')).toBeVisible();
  await expect(page.locator('.skill-chip')).toHaveText(/\/deploy/);
  await expect(page.getByRole('button', { name: 'Pick again' })).toHaveCount(0);

  // Sent: the payload carries the skill and the plain text; the composer clears.
  await composer.press('Enter');
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2]).toMatchObject({
    text: 'Ship it',
    runtime: 'codex',
    skill: { installationId: 'a'.repeat(64), contentHash: 'a'.repeat(64) },
  });
  await expect(composer).toHaveValue('');
  await expect(page.locator('.skill-chip')).toHaveCount(0);

  // Escape closes the list and leaves the text; a slash query with no match is plain text.
  await composer.pressSequentially('/');
  await expect(listbox).toBeVisible();
  await composer.press('Escape');
  await expect(listbox).toHaveCount(0);
  await expect(composer).toHaveValue('/');
  // Still closed after Escape; only an empty draft and a new / reopens it.
  await composer.pressSequentially('zzz');
  await expect(listbox).toHaveCount(0);
  await composer.fill('');
  await composer.pressSequentially('/zzz');
  await expect(page.getByText('No skill matches /zzz; it sends as plain text.')).toBeVisible();
  await composer.press('Enter');
  await expect.poll(() => sent.length).toBe(4);
  expect(sent[3]).toMatchObject({ text: '/zzz', runtime: 'codex' });
  expect(sent[3]).not.toHaveProperty('skill');
});
