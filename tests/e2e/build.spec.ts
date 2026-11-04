import { expect, type Page, test } from '@playwright/test';
import type { WorkspaceState } from '../../packages/shared/src/index.js';

async function engineAction(page: Page, name: 'Refresh') {
  const details = page.locator('.engine-details');
  if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open)))
    await details.locator('summary').click();
  await details.getByRole('button', { name, exact: true }).click();
  if (name === 'Refresh') await page.keyboard.press('Escape');
}

async function openProjectSettings(page: Page) {
  await page.getByLabel('Project actions', { exact: true }).click();
  await page.getByRole('button', { name: 'Project settings', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Project settings' })).toBeVisible();
}

async function openNewProject(page: Page) {
  await page.getByRole('button', { name: 'New project', exact: true }).click();
}

test('native Browse selects, cancels, reports errors and never submits the form', async ({
  page,
}) => {
  let calls = 0;
  let creates = 0;
  let release: (() => void) | undefined;
  await page.route('**/api/v1/projects', (route) => {
    creates++;
    return route.abort();
  });
  await page.route('**/api/v1/directories/select', async (route) => {
    calls++;
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ path: calls === 1 ? '/manual' : '/selected' });
    if (calls === 1) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await route.fulfill({ json: { status: 'selected', path: '/selected' } });
    } else if (calls === 2) await route.fulfill({ json: { status: 'cancelled' } });
    else
      await route.fulfill({ status: 503, json: { error: 'Workstation folder chooser timed out' } });
  });
  await page.goto('/project');
  await openNewProject(page);
  const dialog = page.getByRole('dialog', { name: 'New project' });
  const path = dialog.getByLabel('Directory on workstation');
  await path.fill('/manual');
  await dialog.getByRole('button', { name: 'Browse', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Browse', exact: true })).toBeDisabled();
  await expect.poll(() => !!release).toBe(true);
  expect(calls).toBe(1);
  release?.();
  await expect(path).toHaveValue('/selected');
  await dialog.getByRole('button', { name: 'Browse', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('cancelled');
  await expect(path).toHaveValue('/selected');
  await dialog.getByRole('button', { name: 'Browse', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('Enter an absolute path manually');
  await expect(path).toHaveValue('/selected');
  await expect(dialog.getByRole('button', { name: /Browse/ })).toHaveCount(1);
  await expect(dialog.getByRole('region', { name: 'Folders on workstation' })).toHaveCount(0);
  expect(creates).toBe(0);
});

for (const leave of ['close', 'unmount'])
  test(`native Browse aborts its request on ${leave}`, async ({ page }) => {
    await page.addInitScript(() => {
      const original = window.fetch;
      window.fetch = (input, init) => {
        if (String(input).endsWith('/directories/select'))
          init?.signal?.addEventListener('abort', () => {
            document.documentElement.dataset.nativeAborted = 'true';
          });
        return original(input, init);
      };
    });
    let release: (() => void) | undefined;
    await page.route('**/api/v1/directories/select', async (route) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await route.fulfill({ json: { status: 'selected', path: '/late' } }).catch(() => undefined);
    });
    await page.goto('/project');
    await openNewProject(page);
    await page.getByRole('button', { name: 'Browse', exact: true }).click();
    await expect.poll(() => !!release).toBe(true);
    if (leave === 'close') await page.getByRole('button', { name: 'Close new project' }).click();
    else
      await page.evaluate(() => {
        history.pushState(null, '', '/missing-view');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
    await expect(page.locator('html')).toHaveAttribute('data-native-aborted', 'true');
    release?.();
    if (leave === 'unmount') await page.getByRole('link', { name: 'Return to Projects' }).click();
    await openNewProject(page);
    await expect(page.getByLabel('Directory on workstation')).toHaveValue('');
  });

test('native selection in creation and settings saves validated paths', async ({ page }) => {
  await page.goto('/project');
  await openNewProject(page);
  const dialog = page.getByRole('dialog', { name: 'New project' });
  await dialog.getByLabel('Project name', { exact: true }).fill(`Folder browser ${Date.now()}`);
  const path = dialog.getByLabel('Directory on workstation');
  await path.fill(process.cwd());
  await page.route('**/api/v1/directories/select', (route) =>
    route.fulfill({ json: { status: 'selected', path: `${process.cwd()}/apps/web` } }),
  );
  await dialog.getByRole('button', { name: 'Browse', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(path).toHaveValue(`${process.cwd()}/apps/web`);
  await dialog.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await openProjectSettings(page);
  const settings = page.getByRole('dialog', { name: 'Project settings' });
  const attached = settings.getByLabel('Attached directory (optional)');
  await expect(attached).toHaveValue(`${process.cwd()}/apps/web`);
  await page.route('**/api/v1/directories/select', (route) =>
    route.fulfill({ json: { status: 'selected', path: `${process.cwd()}/apps` } }),
  );
  await settings.getByRole('button', { name: 'Browse', exact: true }).click();
  await expect(attached).toHaveValue(`${process.cwd()}/apps`);
  await settings.getByRole('button', { name: 'Save project settings' }).click();
  await expect(attached).toHaveValue(`${process.cwd()}/apps`);
  await page.reload();
  await openProjectSettings(page);
  await expect(page.getByLabel('Attached directory (optional)')).toHaveValue(
    `${process.cwd()}/apps`,
  );
});

test('missing native endpoint reports restart guidance and preserves manual path on narrow screens', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/project');
  await page.getByText('Workspace navigation', { exact: true }).click();
  await openNewProject(page);
  const dialog = page.getByRole('dialog', { name: 'New project' });
  const path = dialog.getByLabel('Directory on workstation');
  await path.fill('/manual');
  await page.route('**/api/v1/directories/select', (route) =>
    route.fulfill({ status: 404, json: { error: 'Not found' } }),
  );
  await dialog.getByRole('button', { name: 'Browse', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('Restart the updated workstation engine');
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('region', { name: 'Folders on workstation' })).toHaveCount(0);
  await expect(path).toHaveValue('/manual');
});

test('workbench collapse, context inspector, and narrow keyboard layout retain the connection', async ({
  page,
}, testInfo) => {
  const createdAt = '2026-10-24T12:00:00Z';
  const instructions = `Read the evidence first.\n<script>plain text only</script>\n${'Full project context. '.repeat(80)}`;
  const state: WorkspaceState = {
    projects: [
      { id: 'p', name: 'Workspace research', path: '/srv/research', instructions, createdAt },
      { id: 'q', name: 'Design notes', path: null, instructions: '', createdAt },
    ],
    sessions: [{ id: 's', projectId: 'p', title: 'Investigate runtime recovery', createdAt }],
    runs: [],
    approvals: [],
    activity: [],
  };
  await page.route('**/api/v1/state', (route) => {
    expect(route.request().headers().authorization).toBeUndefined();
    return route.fulfill({ json: state });
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/project');
  await expect(page.locator('.project-card')).toHaveCount(2);
  await page.screenshot({
    path: testInfo.outputPath('workbench-projects-desktop.png'),
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).focus();
  await page.keyboard.press('Enter');
  const reopen = page.getByRole('button', { name: 'Expand sidebar', exact: true });
  await expect(reopen).toBeFocused();
  await expect(reopen).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('navigation', { name: 'Workspace', exact: true })).toBeHidden();
  await page
    .locator('.project-home')
    .getByRole('button', { name: /Workspace research/ })
    .click();
  await expect(page).toHaveURL('/project/p');
  await page.screenshot({
    path: testInfo.outputPath('workbench-project-overview-desktop.png'),
    fullPage: true,
  });
  await reopen.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await page
    .locator('.overview-sessions')
    .getByRole('button', { name: /Investigate runtime recovery/ })
    .click();
  const inspector = page.getByRole('complementary', { name: 'Session details', exact: true });
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('.project-instructions')).toHaveText(instructions);
  await expect(inspector).toContainText('/srv/research');
  await expect(inspector.locator('script')).toHaveCount(0);
  const inspectorBounds = await inspector.boundingBox();
  expect(inspectorBounds && inspectorBounds.y + inspectorBounds.height <= 1000).toBe(true);
  await inspector.focus();
  await page.keyboard.press('End');
  await expect.poll(() => inspector.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await inspector.evaluate((element) => {
    element.scrollTop = 0;
  });
  const savedInstructions = inspector.getByRole('region', { name: 'Saved project instructions' });
  await savedInstructions.focus();
  await page.keyboard.press('End');
  await expect
    .poll(() => savedInstructions.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await savedInstructions.evaluate((element) => {
    element.scrollTop = 0;
    (element as HTMLElement).blur();
  });
  await page.screenshot({
    path: testInfo.outputPath('workbench-session-expanded-desktop.png'),
    fullPage: true,
  });
  const toggle = page.getByRole('button', { name: 'Session details', exact: true });
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(inspector).toBeHidden();
  await page.screenshot({
    path: testInfo.outputPath('workbench-session-collapsed-desktop.png'),
    fullPage: true,
  });
  await page.getByRole('button', { name: 'View project context' }).click();
  await expect(inspector).toBeFocused();
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await expect(page.locator('.project-card')).toHaveCount(2);
  await page.goBack();
  await expect(page).toHaveURL('/project/p/sessions/s');
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 375, height: 812 });
  expect(
    await page
      .locator('#session-heading')
      .evaluate((element) => getComputedStyle(element).paddingRight),
  ).toBe('0px');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: testInfo.outputPath('workbench-session-mobile.png'),
    fullPage: true,
  });
  await page.keyboard.press('Enter');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('.project-instructions')).toHaveText(instructions);
  await page.screenshot({
    path: testInfo.outputPath('workbench-session-mobile-expanded.png'),
    fullPage: true,
  });
  await page.getByText('Workspace navigation', { exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Projects', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Workspace navigation', { exact: true })).toBeFocused();
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeHidden();
  expect(await toggle.evaluate((element) => getComputedStyle(element).transitionDuration)).toBe(
    '0s',
  );
  for (const viewport of [
    { width: 375, height: 812 },
    { width: 812, height: 375 },
  ]) {
    await page.setViewportSize(viewport);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
});

for (const [alias, heading] of [
  ['/', 'Projects'],
  ['/projects/p', 'Legacy project'],
  ['/projects/p/sessions/s', 'Legacy session'],
] as const) {
  test(`legacy ${alias} retains the connection across canonical navigation and Back`, async ({
    page,
  }) => {
    const createdAt = '2026-10-24T12:00:00Z';
    const state: WorkspaceState = {
      projects: [
        { id: 'p', name: 'Legacy project', path: null, instructions: '', createdAt },
        { id: 'q', name: 'Other project', path: null, instructions: '', createdAt },
      ],
      sessions: [{ id: 's', projectId: 'p', title: 'Legacy session', createdAt }],
      runs: [],
      approvals: [],
      activity: [],
    };
    await page.route('**/api/v1/state', (route) => {
      expect(route.request().headers().authorization).toBeUndefined();
      return route.fulfill({ json: state });
    });
    await page.goto(alias);
    await expect(page).toHaveURL(alias);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
    const projects = page.getByRole('link', { name: 'Projects', exact: true });
    await expect(projects).toHaveAttribute('href', '/project');
    if (alias !== '/')
      await expect(page.locator('.breadcrumb')).toHaveAttribute('href', '/project/p');
    await projects.click();
    await expect(page).toHaveURL('/project');
    await page
      .locator('.project-home')
      .getByRole('button', { name: /Legacy project/ })
      .click();
    await expect(page).toHaveURL('/project/p');
    await page
      .locator('.overview-sessions')
      .getByRole('button', { name: /Legacy session/ })
      .click();
    await expect(page).toHaveURL('/project/p/sessions/s');
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await expect(page).toHaveURL('/chat');
    for (const path of ['/project/p/sessions/s', '/project/p', '/project', alias]) {
      await page.goBack();
      await expect(page).toHaveURL(path);
      await expect(page.getByText('Connected', { exact: true })).toBeVisible();
      await expect(page.getByLabel('Engine token')).toHaveCount(0);
      if (path === '/project' || path === '/') {
        await expect(page.locator('.project-home .project-card')).toHaveCount(2);
        await expect(page.locator('.sidebar [aria-pressed="true"]')).toHaveCount(0);
      }
    }
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
    await engineAction(page, 'Refresh');
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  });
}

test('retains one project settings draft and errors across overview and session views', async ({
  page,
}) => {
  const createdAt = '2026-10-24T12:00:00Z';
  const project = {
    id: 'p',
    name: 'Shared settings',
    path: '/srv/original',
    instructions: 'Saved context',
    createdAt,
  };
  const state: WorkspaceState = {
    projects: [project],
    sessions: [{ id: 's', projectId: 'p', title: 'Draft session', createdAt }],
    runs: [],
    approvals: [],
    activity: [],
  };
  let failSave = true;
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/v1/projects/p/settings', (route) => {
    if (failSave) return route.fulfill({ status: 503, json: { error: 'Save unavailable' } });
    Object.assign(project, route.request().postDataJSON());
    return route.fulfill({ json: project });
  });
  await page.goto('/project/p');
  await openProjectSettings(page);
  const instructions = page.getByLabel('Project instructions', { exact: true });
  const path = page.getByLabel('Attached directory (optional)');
  await instructions.fill('Overview draft');
  await path.fill('/srv/draft');
  await page.getByRole('button', { name: 'Save project settings', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Save unavailable');
  await page.keyboard.press('Escape');
  await page
    .locator('.overview-sessions')
    .getByRole('button', { name: /Draft session/ })
    .click();
  await openProjectSettings(page);
  await expect(instructions).toHaveValue('Overview draft');
  await expect(path).toHaveValue('/srv/draft');
  await expect(page.getByRole('alert')).toContainText('Save unavailable');
  await instructions.fill('Session draft');
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Shared settings', exact: true }).click();
  await openProjectSettings(page);
  await expect(instructions).toHaveValue('Session draft');
  await expect(path).toHaveValue('/srv/draft');
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await expect(instructions).toHaveValue('Saved context');
  await expect(path).toHaveValue('/srv/original');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await instructions.fill('Saved from overview');
  failSave = false;
  await page.getByRole('button', { name: 'Save project settings', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Discard changes' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page
    .locator('.overview-sessions')
    .getByRole('button', { name: /Draft session/ })
    .click();
  await openProjectSettings(page);
  await expect(instructions).toHaveValue('Saved from overview');
  await expect(page.getByRole('button', { name: 'Discard changes' })).toBeDisabled();
  await expect(page.getByRole('dialog', { name: 'Project settings' })).toHaveCount(1);
});

for (const control of ['Projects', 'Collapse sidebar']) {
  test(`transfers ${control} focus to mobile navigation and restores desktop focus`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 812, height: 700 });
    await page.goto('/project');
    const original =
      control === 'Projects'
        ? page.getByRole('link', { name: control, exact: true })
        : page.getByRole('button', { name: control, exact: true });
    await original.focus();
    await page.setViewportSize({ width: 375, height: 812 });
    const summary = page.getByText('Workspace navigation', { exact: true });
    await expect(summary).toBeFocused();
    await expect(page.getByRole('navigation', { name: 'Workspace', exact: true })).toBeHidden();
    await page.keyboard.press('Enter');
    await page.getByRole('link', { name: 'Projects', exact: true }).focus();
    await page.keyboard.press('Escape');
    await expect(summary).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.setViewportSize({ width: 812, height: 700 });
    await expect(original).toBeFocused();
  });
}

test('resets inspector scroll per session and instruction scroll per project', async ({ page }) => {
  const createdAt = '2026-10-24T12:00:00Z';
  const state: WorkspaceState = {
    projects: ['a', 'b'].map((id) => ({
      id,
      name: `Project ${id}`,
      path: `/srv/${id}`,
      instructions: `${id} context\n`.repeat(300),
      createdAt,
    })),
    sessions: [
      { id: 'a1', projectId: 'a', title: 'First A session', createdAt },
      { id: 'a2', projectId: 'a', title: 'Second A session', createdAt },
      { id: 'b1', projectId: 'b', title: 'First B session', createdAt },
    ],
    runs: [],
    approvals: [],
    activity: [],
  };
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto('/project/a/sessions/a1');
  const inspector = page.getByRole('complementary', { name: 'Session details', exact: true });
  const instructions = inspector.getByRole('region', { name: 'Saved project instructions' });
  const scrollContext = async () => {
    for (const container of [inspector, instructions]) {
      await container.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect
        .poll(() => container.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(0);
    }
  };
  await scrollContext();
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'Second A session', exact: true })
    .click();
  await expect(page).toHaveURL('/project/a/sessions/a2');
  await expect.poll(() => inspector.evaluate((element) => element.scrollTop)).toBe(0);
  await scrollContext();
  await page.getByRole('button', { name: 'Toggle Project b sessions', exact: true }).click();
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'First B session', exact: true })
    .click();
  await expect(page).toHaveURL('/project/b/sessions/b1');
  await expect(instructions).toHaveText('b context\n'.repeat(300));
  for (const container of [inspector, instructions]) {
    await expect.poll(() => container.evaluate((element) => element.scrollTop)).toBe(0);
  }
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
});

test('delayed project creation preserves browser Back navigation to a known workspace route', async ({
  page,
}) => {
  const state: WorkspaceState = {
    projects: [],
    sessions: [],
    runs: [],
    approvals: [],
    activity: [],
  };
  let finish: (() => void) | undefined;
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/v1/projects', async (route) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    const project = {
      id: 'late-project',
      name: 'Late project',
      path: null,
      instructions: '',
      createdAt: '2026-10-24T12:00:00Z',
    };
    state.projects.push(project);
    await route.fulfill({ json: project });
  });
  await page.goto('/approvals');
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await openNewProject(page);
  await page.getByLabel('Project name', { exact: true }).fill('Late project');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect.poll(() => !!finish).toBe(true);
  await page.goBack();
  await expect(page).toHaveURL('/approvals');
  finish?.();
  await expect(page.getByRole('dialog', { name: 'New project' })).toHaveCount(0);
  await page.waitForLoadState('networkidle');
  await expect(page).toHaveURL('/approvals');
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await expect(page.locator('.project-home .project-card')).toContainText('Late project');
});

for (const [kind, leave] of [
  ['session', 'unmount'],
  ['session', 'unknown route'],
  ['project', 'unknown route'],
] as const) {
  test(`ignores delayed ${kind} creation after ${leave} and reconnect`, async ({ page }) => {
    const createdAt = '2026-10-24T12:00:00Z';
    const project = { id: 'a', name: 'Original project', path: null, instructions: '', createdAt };
    let finish: (() => void) | undefined;
    let completed = false;
    await page.route('**/api/v1/state', (route) =>
      route.fulfill({
        json: { projects: [project], sessions: [], runs: [], approvals: [], activity: [] },
      }),
    );
    await page.route(`**/api/v1/${kind === 'session' ? 'sessions' : 'projects'}`, async (route) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      await route.fulfill({
        json:
          kind === 'session'
            ? { id: 'late-session', projectId: 'a', title: 'Late session', createdAt }
            : { ...project, id: 'late-project', name: 'Late project' },
      });
      completed = true;
    });
    await page.goto('/missing-view');
    await page.getByRole('link', { name: 'Return to Projects', exact: true }).click();
    await page
      .locator('.project-list')
      .getByRole('button', { name: project.name, exact: true })
      .click();
    if (kind === 'session') {
      await page.getByRole('button', { name: 'New session', exact: true }).click();
    } else {
      await page.getByRole('button', { name: 'New project', exact: true }).click();
      await page.getByLabel('Project name', { exact: true }).fill('Late project');
      await page.getByRole('button', { name: 'Create project', exact: true }).click();
      await page.goBack();
    }
    await expect.poll(() => !!finish).toBe(true);
    if (leave === 'unmount') {
      await page.evaluate(() => {
        history.pushState(null, '', '/missing-view');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      await page.getByRole('link', { name: 'Return to Projects', exact: true }).click();
    } else {
      if (kind === 'session') await page.goBack();
      await page.goBack();
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      await page.getByRole('link', { name: 'Return to Projects', exact: true }).click();
    }
    await page.getByRole('link', { name: /^Approvals/ }).click();
    await expect(page).toHaveURL('/approvals');
    finish?.();
    await expect.poll(() => completed).toBe(true);
    await page.waitForLoadState('networkidle');
    await expect(page).toHaveURL('/approvals');
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Approvals', level: 1 })).toBeVisible();
  });
}

test('actionable approval counts expire outside Approvals and exclude blocked history', async ({
  page,
}, testInfo) => {
  const createdAt = '2026-10-24T12:00:00Z';
  await page.clock.install({ time: new Date(createdAt) });
  const state: WorkspaceState = {
    projects: [{ id: 'p', name: 'Approval project', path: null, instructions: '', createdAt }],
    sessions: [{ id: 's', projectId: 'p', title: 'Approval session', createdAt }],
    runs: [
      {
        id: 'r',
        sessionId: 's',
        runtime: 'claude',
        status: 'running',
        incarnationId: 'i',
        createdAt,
      },
    ],
    approvals: [
      {
        id: 'approval',
        runId: 'r',
        incarnationId: 'i',
        requestId: 'request',
        fingerprint: 'exact',
        operation: { command: 'git status' },
        status: 'pending',
        consumedAt: null,
        expiresAt: '2026-10-24T12:00:02Z',
        createdAt,
      },
    ],
    activity: [],
  };
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.goto('/project/p/sessions/s');
  const badges = page.locator('.sidebar .count, .sidebar .badge');
  await expect(badges).toHaveCount(0);
  await expect(page.locator('.session-approvals')).toContainText('1 actionable approval');
  await page.clock.runFor(2100);
  await expect(badges).toHaveCount(0);
  await expect(page.locator('.session-approvals')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('expired-session.png'), fullPage: true });
  await page.getByRole('link', { name: 'Approvals', exact: true }).click();
  await expect(page.getByText('Request expired', { exact: true })).toBeVisible();
  await expect(page.locator('#approvals-heading + span')).toHaveText('0 actionable requests');
  await expect(page.getByRole('button', { name: 'Approve exact request' })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('blocked-approvals.png'), fullPage: true });
  const approval = state.approvals[0];
  const run = state.runs[0];
  if (!approval || !run) throw new Error('Missing approval fixture');
  approval.expiresAt = '2026-10-25T12:00:00Z';
  run.incarnationId = 'new-incarnation';
  await engineAction(page, 'Refresh');
  await expect(page.getByText('Stale runner incarnation', { exact: true })).toBeVisible();
  await expect(badges).toHaveCount(0);
  await page.goBack();
  await expect(page.locator('.session-approvals')).toHaveCount(0);
  run.incarnationId = 'i';
  await engineAction(page, 'Refresh');
  await expect(badges).toHaveCount(0);
  await expect(page.locator('.session-approvals')).toContainText('1 actionable approval');
  run.status = 'completed';
  await engineAction(page, 'Refresh');
  await expect(badges).toHaveCount(0);
  await expect(page.locator('.session-approvals')).toHaveCount(0);
  await page.getByRole('link', { name: 'Approvals', exact: true }).click();
  await expect(page.getByText('Run is not active', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve exact request' })).toBeDisabled();
});

for (const mobile of [false, true]) {
  test(`project-first navigation and contextual actionable approvals (${mobile ? 'mobile' : 'desktop'})`, async ({
    page,
  }, testInfo) => {
    if (mobile) await page.setViewportSize({ width: 375, height: 812 });
    const createdAt = '2026-10-24T12:00:00Z';
    const state: WorkspaceState = {
      projects: [
        { id: 'p', name: 'Research project', path: null, instructions: '', createdAt },
        { id: 'second', name: 'Second project', path: null, instructions: '', createdAt },
      ],
      sessions: [
        { id: 's', projectId: 'p', title: 'Selected session', createdAt },
        { id: 'other', projectId: 'p', title: 'Other session', createdAt },
      ],
      runs: [
        {
          id: 'r',
          sessionId: 's',
          runtime: 'claude',
          status: 'running',
          incarnationId: 'i',
          createdAt,
        },
        {
          id: 'other-r',
          sessionId: 'other',
          runtime: 'codex',
          status: 'running',
          incarnationId: 'i',
          createdAt,
        },
      ],
      approvals: ['pending', 'approved', 'pending'].map((status, index) => ({
        id: `approval-${index}`,
        runId: index === 2 ? 'other-r' : 'r',
        incarnationId: 'i',
        requestId: `request-${index}`,
        fingerprint: 'exact',
        operation: { command: 'git status' },
        status: status as 'pending' | 'approved',
        consumedAt: null,
        expiresAt: '2099-10-24T13:00:00Z',
        createdAt,
      })),
      activity: [
        { id: 1, type: 'project.created', runId: null, data: { projectId: 'p' }, createdAt },
      ],
    };
    await page.route('**/api/v1/state', (route) => {
      expect(route.request().headers().authorization).toBeUndefined();
      return route.fulfill({ json: state });
    });
    await page.goto('/inbox');
    await expect(page.getByRole('heading', { name: 'Approvals', level: 1 })).toBeVisible();
    if (mobile) await page.getByText('Workspace navigation', { exact: true }).click();
    const sidebar = page.getByRole('complementary', { name: 'Workspace sidebar' });
    const approvals = sidebar.getByRole('link', { name: 'Approvals', exact: true });
    await expect(approvals).toBeVisible();
    await expect(page.locator('#approvals-heading + span')).toHaveText('2 actionable requests');
    await expect(sidebar.getByText('Projects', { exact: true })).toHaveCount(1);
    await expect(sidebar.locator('.count, .badge')).toHaveCount(0);
    const newProject = sidebar.getByRole('button', { name: 'New project', exact: true });
    await expect(newProject).toHaveCount(0);
    const projects = sidebar.getByRole('link', { name: 'Projects', exact: true });
    await projects.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/project');
    await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
    const container = sidebar.locator('.projects-nav-container');
    await expect(container).toHaveClass(/selected/);
    await expect(container.getByRole('link', { name: 'Projects', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(container.locator('a + button[aria-label="New project"]')).toHaveCount(1);
    await projects.focus();
    await page.keyboard.press('Tab');
    await expect(newProject).toBeFocused();
    await expect(page.locator('.project-home .project-card')).toHaveCount(2);
    await expect(page.getByRole('link', { name: /^(Build|Inbox)$/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /^(Build|Inbox)$/ })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('home.png'), fullPage: true });
    await page
      .locator('.project-home')
      .getByRole('button', { name: /Research project/ })
      .click();
    await expect(page).toHaveURL('/project/p');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Research project');
    await expect(page.locator('#project-sessions-heading + span')).toHaveText('2');
    await expect(sidebar.getByRole('region', { name: 'Projects', exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('project.png'), fullPage: true });
    await page
      .locator('.overview-sessions')
      .getByRole('button', { name: /Selected session/ })
      .click();
    await expect(page).toHaveURL('/project/p/sessions/s');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Selected session');
    await expect(page.getByRole('navigation', { name: 'Project breadcrumb' })).toContainText(
      'Research project',
    );
    await expect(page.getByLabel('Session title')).toHaveCount(0);
    const contextual = page.getByRole('link', {
      name: '1 actionable approval in this session · Review all approvals',
      exact: true,
    });
    await expect(contextual).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('session.png'), fullPage: true });
    await contextual.click();
    await expect(page).toHaveURL('/approvals');
    await expect(page.locator('#approvals-heading + span')).toHaveText('2 actionable requests');
    await page.goBack();
    await expect(page).toHaveURL('/project/p/sessions/s');
    await expect(
      page.getByRole('button', { name: 'Selected session', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await page.getByText('More', { exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.screenshot({ path: testInfo.outputPath('navigation.png'), fullPage: true });
    await page.getByRole('link', { name: 'Activity', exact: true }).click();
    await expect(page).toHaveURL('/activity');
    await expect(newProject).toHaveCount(0);
    await expect(container).not.toHaveClass(/selected/);
    await expect(page.locator('.activity-list')).toContainText('Project created');
    await page.goBack();
    await page.goBack();
    await expect(page).toHaveURL('/project/p');
    await page.goBack();
    await expect(page).toHaveURL('/project');
    await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
    await expect(page.locator('.project-home .project-card')).toHaveCount(2);
    await page.goBack();
    await expect(page).toHaveURL('/inbox');
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await expect(approvals).toBeVisible();
    if (state.approvals[0]) state.approvals[0].status = 'denied';
    await engineAction(page, 'Refresh');
    await expect(approvals).toBeVisible();
    await expect(page.locator('#approvals-heading + span')).toHaveText('1 actionable requests');
    await expect(sidebar.locator('.count, .badge')).toHaveCount(0);
    await page.getByRole('button', { name: 'Research project', exact: true }).click();
    await page
      .locator('.overview-sessions')
      .getByRole('button', { name: /Selected session/ })
      .click();
    await expect(page.locator('.session-approvals')).toHaveCount(0);
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

test('Projects returns from a session to every project and restores modal focus after a view switch', async ({
  page,
}, testInfo) => {
  const createdAt = '2026-10-24T12:00:00Z';
  const state: WorkspaceState = {
    projects: [
      { id: 'a', name: 'Project A', path: null, instructions: '', createdAt },
      { id: 'b', name: 'Project B', path: null, instructions: '', createdAt },
    ],
    sessions: [{ id: 's', projectId: 'a', title: 'Session A', createdAt }],
    runs: [],
    approvals: [],
    activity: [],
  };
  await page.route('**/api/v1/state', (route) => {
    expect(route.request().headers().authorization).toBeUndefined();
    return route.fulfill({ json: state });
  });
  await page.goto('/approvals');
  const projects = page.getByRole('link', { name: 'Projects', exact: true });
  await projects.click();
  for (const id of ['a', 'b']) {
    const name = `Project ${id.toUpperCase()}`;
    await page
      .locator('.project-home')
      .getByRole('button', { name: new RegExp(name) })
      .click();
    await expect(page).toHaveURL(`/project/${id}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);
    if (id === 'a') {
      await page
        .locator('.overview-sessions')
        .getByRole('button', { name: /Session A/ })
        .click();
      await expect(page).toHaveURL('/project/a/sessions/s');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Session A');
    }
    await projects.click();
    await expect(page).toHaveURL('/project');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Projects');
    await expect(page.locator('.project-home .project-card')).toHaveCount(2);
    await expect(page.locator('.sidebar [aria-pressed="true"]')).toHaveCount(0);
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  }
  await page.screenshot({ path: testInfo.outputPath('all-projects.png'), fullPage: true });
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await expect(page.getByLabel('Project name', { exact: true })).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL('/project/b');
  await page.goBack();
  await expect(page).toHaveURL('/project');
  await page.goBack();
  await expect(page).toHaveURL('/project/a/sessions/s');
  await page.goBack();
  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL('/approvals');
  await expect(page.getByRole('button', { name: 'New project', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Approvals', exact: true })).toBeFocused();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
});

test('preserves dirty project settings across polling and resets only on save or discard', async ({
  page,
}) => {
  await page.clock.install();
  const project = {
    id: 'draft-project',
    name: 'Draft project',
    path: '/srv/original',
    instructions: 'Original instructions',
    createdAt: '2026-10-24T12:00:00Z',
  };
  let requests = 0;
  let failSave = true;
  let failRefresh = false;
  await page.route('**/api/v1/state', (route) => {
    requests++;
    if (failRefresh) return route.fulfill({ status: 503, json: { error: 'State unavailable' } });
    return route.fulfill({
      json: { projects: [project], sessions: [], runs: [], approvals: [], activity: [] },
    });
  });
  await page.route('**/api/v1/projects/draft-project/settings', async (route) => {
    if (failSave) return route.fulfill({ status: 503, json: { error: 'Storage unavailable' } });
    expect(route.request().postDataJSON()).toEqual({
      path: '/srv/draft',
      instructions: 'Unsaved instructions',
    });
    Object.assign(project, route.request().postDataJSON());
    await route.fulfill({ json: project });
  });
  await page.goto('/project/draft-project');
  await openProjectSettings(page);
  const path = page.getByLabel('Attached directory (optional)');
  const instructions = page.getByLabel('Project instructions', { exact: true });
  await path.fill('/srv/draft');
  await instructions.fill('Unsaved instructions');
  project.path = '/srv/other-tab';
  project.instructions = 'Other tab instructions';
  const before = requests;
  await page.clock.runFor(3100);
  await expect.poll(() => requests).toBeGreaterThan(before);
  await expect(page.getByText('/srv/other-tab', { exact: true })).toBeVisible();
  await expect(path).toHaveValue('/srv/draft');
  await expect(instructions).toHaveValue('Unsaved instructions');
  await page.getByRole('button', { name: 'Save project settings' }).click();
  await expect(page.getByRole('alert')).toContainText('Storage unavailable');
  await expect(instructions).toHaveValue('Unsaved instructions');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('Project actions', { exact: true })).toBeFocused();
  await openProjectSettings(page);
  await expect(instructions).toHaveValue('Unsaved instructions');
  await expect(page.getByRole('alert')).toContainText('Storage unavailable');
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(instructions).toHaveValue('Other tab instructions');
  await path.fill('/srv/draft');
  await instructions.fill('Unsaved instructions');
  failSave = false;
  failRefresh = true;
  await page.getByRole('button', { name: 'Save project settings' }).click();
  await page.getByRole('button', { name: 'Close project settings' }).click();
  await expect(page.getByRole('alert')).toContainText('last received state');
  failRefresh = false;
  await engineAction(page, 'Refresh');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await openProjectSettings(page);
  await expect(path).toHaveValue('/srv/draft');
  await expect(instructions).toHaveValue('Unsaved instructions');
  await instructions.fill('Discard me');
  await path.fill('/srv/discard');
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(path).toHaveValue('/srv/draft');
  await expect(instructions).toHaveValue('Unsaved instructions');
  project.path = '/srv/latest';
  project.instructions = 'Latest saved instructions';
  await page.clock.runFor(3100);
  await expect(path).toHaveValue('/srv/latest');
  await expect(instructions).toHaveValue('Latest saved instructions');
});

for (const mobile of [false, true]) {
  test(`project dialogs support keyboard, failures, and creation (${mobile ? 'mobile' : 'desktop'})`, async ({
    page,
  }, testInfo) => {
    if (mobile) await page.setViewportSize({ width: 375, height: 812 });
    const state: WorkspaceState = {
      projects: [],
      sessions: [],
      runs: [],
      approvals: [],
      activity: [],
    };
    const deferred: { finish?: () => void } = {};
    const complete = () => deferred.finish?.();
    let fail = true;
    let creates = 0;
    await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
    await page.route('**/api/v1/projects', async (route) => {
      creates++;
      await new Promise<void>((resolve) => {
        deferred.finish = resolve;
      });
      if (fail) return route.fulfill({ status: 400, json: { error: 'Directory does not exist' } });
      const project = {
        id: 'new-project',
        ...route.request().postDataJSON(),
        createdAt: '2026-10-24T12:00:00Z',
      };
      state.projects.push(project);
      await route.fulfill({ json: project });
    });
    await page.route('**/api/v1/projects/new-project/settings', async (route) => {
      expect(route.request().postDataJSON()).toEqual({ instructions: 'Saved shared context' });
      const project = state.projects[0];
      Object.assign(project ?? {}, route.request().postDataJSON());
      await route.fulfill({ json: project });
    });
    await page.goto('/project');
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    if (
      mobile &&
      !(await page.getByRole('button', { name: 'New project', exact: true }).isVisible())
    ) {
      await page.getByText('Workspace navigation', { exact: true }).click();
    }
    const trigger = page.getByRole('button', { name: 'New project', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'New project' });
    const name = page.getByLabel('Project name', { exact: true });
    await expect(name).toBeFocused();
    await expect(page.getByLabel('Directory on workstation')).toBeVisible();
    await expect(page.getByLabel('Project instructions (optional)', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await name.fill('Keyboard project');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(name).toHaveValue('Keyboard project');
    await page.getByRole('button', { name: 'Create project', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Close new project' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByRole('button', { name: 'Create project', exact: true })).toBeFocused();
    const path = page.getByLabel('Directory on workstation');
    await path.fill('relative/path');
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    expect(creates).toBe(0);
    await expect(path).toBeVisible();
    await expect(path).toBeFocused();
    expect(await path.evaluate((input: HTMLInputElement) => input.validity.patternMismatch)).toBe(
      true,
    );
    await path.fill('/missing');
    await page
      .getByLabel('Project instructions (optional)', { exact: true })
      .fill('Keep this context');
    await page.screenshot({
      path: testInfo.outputPath(`new-project-${mobile ? 'mobile' : 'desktop'}.png`),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await expect.poll(() => !!deferred.finish).toBe(true);
    await expect(trigger).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Close new project' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    expect(creates).toBe(1);
    complete();
    await expect(dialog.getByRole('alert')).toContainText('Directory does not exist');
    await expect(name).toHaveValue('Keyboard project');
    await expect(path).toHaveValue('/missing');
    await expect(page.getByLabel('Project instructions (optional)', { exact: true })).toHaveValue(
      'Keep this context',
    );
    fail = false;
    deferred.finish = undefined;
    await path.fill('');
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await expect.poll(() => !!deferred.finish).toBe(true);
    complete();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL('/project/new-project');
    await expect(
      page.getByRole('heading', { name: 'Keyboard project', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Project settings', exact: true })).toHaveCount(
      0,
    );
    await openProjectSettings(page);
    await expect(page.getByLabel('Project instructions', { exact: true })).toHaveValue(
      'Keep this context',
    );
    await page.getByLabel('Project instructions', { exact: true }).fill('Mobile draft');
    await page.screenshot({
      path: testInfo.outputPath(`project-settings-${mobile ? 'mobile' : 'desktop'}.png`),
      fullPage: true,
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Project actions', { exact: true })).toBeFocused();
    await openProjectSettings(page);
    await expect(page.getByLabel('Project instructions', { exact: true })).toHaveValue(
      'Mobile draft',
    );
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.getByLabel('Project instructions', { exact: true })).toHaveValue(
      'Keep this context',
    );
    await page.getByLabel('Project instructions', { exact: true }).fill('Saved shared context');
    await page.getByRole('button', { name: 'Save project settings' }).click();
    await expect(page.getByRole('button', { name: 'Discard changes' })).toBeDisabled();
    if (mobile) {
      await page.setViewportSize({ width: 812, height: 375 });
      await page.getByRole('button', { name: 'Save project settings' }).focus();
      const bounds = await page
        .getByRole('button', { name: 'Save project settings' })
        .boundingBox();
      expect(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 375).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    await page.getByRole('button', { name: 'Close project settings' }).click();
    await expect(page.getByLabel('Project actions', { exact: true })).toBeFocused();
    await openProjectSettings(page);
    await expect(page.getByLabel('Project instructions', { exact: true })).toHaveValue(
      'Saved shared context',
    );
    await page.keyboard.press('Escape');
  });
}

test('omits an unchanged stale attachment when saving instructions after another tab reattaches it', async ({
  page,
}) => {
  await page.clock.install();
  const project = {
    id: 'stale-project',
    name: 'Stale project',
    path: '/srv/unmounted',
    instructions: 'Original',
    createdAt: '2026-10-24T12:00:00Z',
  };
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({
      json: { projects: [project], sessions: [], runs: [], approvals: [], activity: [] },
    }),
  );
  await page.route('**/api/v1/projects/stale-project/settings', async (route) => {
    const body = route.request().postDataJSON();
    expect(body).toEqual({ instructions: 'Instructions only' });
    project.instructions = body.instructions;
    await route.fulfill({ json: project });
  });
  await page.goto('/project/stale-project');
  await openProjectSettings(page);
  const path = page.getByLabel('Attached directory (optional)');
  const instructions = page.getByLabel('Project instructions', { exact: true });
  await instructions.fill('Instructions only');
  project.path = '/srv/other-tab-attachment';
  await page.clock.runFor(3100);
  await expect(page.getByText('/srv/other-tab-attachment', { exact: true })).toBeVisible();
  await expect(instructions).toHaveValue('Instructions only');
  await page.getByRole('button', { name: 'Save project settings' }).click();
  await expect(page.getByRole('button', { name: 'Save project settings' })).toBeEnabled();
  await expect(path).toHaveValue('/srv/other-tab-attachment');
  await expect(instructions).toHaveValue('Instructions only');
});

test('organizes directory-free projects, edits settings, and retains connection across owned destinations and Back', async ({
  page,
}, testInfo) => {
  await page.goto('/project');
  await openNewProject(page);
  await page.getByLabel('Project name').fill('Notes container');
  await page
    .getByLabel('Project instructions (optional)', { exact: true })
    .fill('Research notes\n<script>plain text</script>');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(page).toHaveURL(/\/project\/[^/]+$/);
  const projectUrl = new URL(page.url()).pathname;
  await expect(page.getByRole('heading', { name: 'Notes container', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openProjectSettings(page);
  await expect(page.getByLabel('Attached directory (optional)')).toHaveValue('');
  await expect(page.getByLabel('Project instructions', { exact: true })).toHaveValue(
    'Research notes\n<script>plain text</script>',
  );
  await expect(page.getByRole('heading', { name: 'Attempt history' })).toHaveCount(0);
  await page.getByLabel('Attached directory (optional)').fill(process.cwd());
  await page.getByLabel('Project instructions', { exact: true }).fill('Updated shared context');
  await page.getByRole('button', { name: 'Save project settings' }).click();
  await expect(page.getByLabel('Project instructions', { exact: true })).toHaveValue(
    'Updated shared context',
  );
  await expect(page.getByText(process.cwd(), { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close project settings' }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: testInfo.outputPath('project-overview-desktop.png'),
    fullPage: true,
  });
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${projectUrl}/sessions/[^/]+$`));
  const sessionUrl = new URL(page.url()).pathname;
  await expect(page.getByRole('heading', { name: 'New session', exact: true })).toBeVisible();
  await expect(page.getByText(/Codex and Claude Code run with your own logins/)).toContainText(
    'the attached directory',
  );
  await page.getByRole('link', { name: 'Notes container', exact: true }).click();
  await expect(page).toHaveURL(projectUrl);
  await page.goBack();
  await expect(page).toHaveURL(sessionUrl);
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  const toggle = page.getByRole('button', { name: 'Toggle Notes container sessions' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(
    page.locator('.session-list').getByRole('button', { name: 'New session', exact: true }),
  ).toHaveCount(0);
  await toggle.click();
  await page.getByText('More', { exact: true }).click();
  await page.getByRole('link', { name: 'Activity', exact: true }).click();
  await expect(page.locator('.activity-list')).not.toContainText('Updated shared context');
  await page.goBack();
  await expect(page).toHaveURL(sessionUrl);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'New session', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Notes container', exact: true }).click();
  await openProjectSettings(page);
  await expect(page.getByLabel('Project instructions', { exact: true })).toHaveValue(
    'Updated shared context',
  );
  await page.getByLabel('Attached directory (optional)').fill('');
  await page.getByRole('button', { name: 'Save project settings' }).click();
  await page.getByRole('button', { name: 'Close project settings' }).click();
  await expect(page.getByText(/Sessions work in a private scratch folder/)).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.screenshot({
    path: testInfo.outputPath('project-overview-mobile.png'),
    fullPage: true,
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 812, height: 375 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('does not open a session through a different project URL', async ({ page }) => {
  const createdAt = '2026-10-24T12:00:00Z';
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({
      json: {
        projects: [
          { id: 'a', name: 'A', path: null, instructions: '', createdAt },
          { id: 'b', name: 'B', path: null, instructions: '', createdAt },
        ],
        sessions: [{ id: 'only-a', projectId: 'a', title: 'Private A session', createdAt }],
        runs: [],
        approvals: [],
        activity: [],
      },
    }),
  );
  await page.goto('/project/b/sessions/only-a');
  await expect(page.getByRole('alert')).toContainText(
    'Project or session not found in this project',
  );
  await expect(page.getByRole('heading', { name: 'Private A session' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Attempt history' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New session', exact: true })).toHaveCount(0);
});

test('records durable intent through the real engine without pretending to launch a runtime', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/project');
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await openNewProject(page);
  await page.getByLabel('Project name').fill('E2E project');
  await page.getByLabel('Directory on workstation').fill(process.cwd());
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(page).toHaveURL(/\/project\/[^/]+$/);
  // Sessions are untitled in the UI until their first message, so name these through the API.
  const projectId = new URL(page.url()).pathname.split('/')[2];
  const titled = async (title: string) =>
    (await (
      await page.request.post('/api/v1/sessions', { data: { projectId, title } })
    ).json()) as {
      id: string;
    };
  const first = await titled('First build');
  await page.goto(`/project/${projectId}/sessions/${first.id}`);
  await expect(page.getByRole('heading', { name: 'First build', exact: true })).toBeVisible();
  await page
    .locator('summary')
    .filter({ hasText: /^Diagnostics/ })
    .click();
  await page.getByRole('button', { name: 'Record unavailable attempt' }).click();
  await expect(page.getByText('Runtime unavailable', { exact: true })).toHaveCount(1);
  // Unavailable attempts must not consume the one-active-run project slot.
  await page.getByRole('button', { name: 'Record unavailable attempt' }).click();
  await expect(page.getByText('Runtime unavailable', { exact: true })).toHaveCount(2);
  const second = await titled('Second build');
  await page.goto(`/project/${projectId}/sessions/${second.id}`);
  await expect(page.getByRole('heading', { name: 'Second build', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Attempt history' })).toHaveCount(0);
  await page.getByRole('button', { name: 'First build', exact: true }).click();
  await page.getByRole('link', { name: /^Approvals/ }).click();
  await expect(page).toHaveURL('/approvals');
  await expect(page.getByRole('heading', { name: 'Approvals', exact: true })).toBeVisible();
  await expect(page.getByText(/No approval requests/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Attempt history' })).toHaveCount(0);
  await page.getByText('More', { exact: true }).click();
  await page.getByRole('link', { name: 'Activity', exact: true }).click();
  await expect(page).toHaveURL('/activity');
  await expect(page.locator('.activity-list > li')).not.toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL('/approvals');
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Projects', exact: true, level: 1 }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'First build', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'First build', exact: true })).toBeVisible();
  await expect(page.getByText('Runtime unavailable', { exact: true })).toHaveCount(2);
  await openNewProject(page);
  await page.getByLabel('Project name').fill('Another project');
  await page.getByLabel('Directory on workstation').fill(`${process.cwd()}/apps/web`);
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Another project', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Attempt history' })).toHaveCount(0);
  await page.getByRole('button', { name: 'E2E project', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sessions', exact: true })).toBeVisible();
  await page
    .locator('.session-list')
    .getByRole('button', { name: 'First build', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'First build', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('Runtime unavailable', { exact: true })).toHaveCount(2);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole('heading', { name: 'First build', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /^Approvals/ })).toBeHidden();
  await page.getByText('Workspace navigation', { exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('link', { name: /^Approvals/ }).click();
  await expect(page).toHaveURL('/approvals');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.setViewportSize({ width: 812, height: 375 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Approvals', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('shows automatic connection progress, offline failure, and Refresh recovery', async ({
  page,
}) => {
  let respond: (() => void) | undefined;
  let fail = true;
  await page.route('**/api/v1/state', async (route) => {
    if (fail) {
      await new Promise<void>((resolve) => {
        respond = resolve;
      });
      await route.fulfill({ status: 503, json: { error: 'Engine offline' } });
    } else {
      await route.fulfill({
        json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] },
      });
    }
  });
  await page.goto('/activity');
  await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible();
  const sidebar = page.getByRole('complementary', { name: 'Workspace sidebar' });
  const newProject = sidebar.getByRole('button', { name: 'New project', exact: true });
  await expect(newProject).toHaveCount(0);
  await expect(sidebar.getByText('Projects', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Connecting…', { exact: true })).toBeVisible();
  await expect(page.getByText('Loading workspace state…')).toBeVisible();
  await expect(newProject).toHaveCount(0);
  await expect(sidebar.getByText('Projects', { exact: true })).toHaveCount(1);
  await expect.poll(() => !!respond).toBe(true);
  respond?.();
  await expect(page.getByRole('alert')).toContainText('Cannot reach workspace state');
  await expect(newProject).toHaveCount(0);
  fail = false;
  await engineAction(page, 'Refresh');
  await expect(page.getByText('No activity recorded yet.')).toBeVisible();
  await expect(newProject).toHaveCount(0);
  await sidebar.getByRole('link', { name: 'Projects', exact: true }).click();
  await expect(newProject).toBeEnabled();
  await expect(page.getByLabel('Engine token')).toHaveCount(0);
});

test('returns to the created session and its project after switching projects during creation', async ({
  page,
}) => {
  const createdAt = '2026-10-24T12:00:00Z';
  const state: WorkspaceState = {
    projects: [
      { id: 'a', name: 'Project A', path: '/srv/a', instructions: '', createdAt },
      { id: 'b', name: 'Project B', path: '/srv/b', instructions: '', createdAt },
    ],
    sessions: [{ id: 'b-session', projectId: 'b', title: 'Existing B session', createdAt }],
    runs: [],
    approvals: [],
    activity: [],
  };
  let complete: (() => void) | undefined;
  await page.route('**/api/v1/state', (route) => route.fulfill({ json: state }));
  await page.route('**/api/v1/sessions', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ projectId: 'a', title: 'New session' });
    await new Promise<void>((resolve) => {
      complete = resolve;
    });
    const session = { id: 'a-session', projectId: 'a', title: 'New A session', createdAt };
    state.sessions.push(session);
    await route.fulfill({ json: session });
  });
  await page.goto('/project/a');
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  await expect.poll(() => !!complete).toBe(true);
  await page.getByRole('button', { name: 'Project B', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Project B', exact: true })).toBeVisible();
  complete?.();
  await expect(page.getByRole('button', { name: 'Project A', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('button', { name: 'New A session', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('heading', { name: 'New A session', exact: true })).toBeVisible();
  await expect(page).toHaveURL('/project/a/sessions/a-session');
});

test('keeps polling timestamps outside the connection live status', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-24T12:00:00Z') });
  let requests = 0;
  await page.route('**/api/v1/state', (route) => {
    requests++;
    return route.fulfill({
      json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] },
    });
  });
  await page.goto('/project');
  const status = page.locator('.connection-bar output');
  await expect(status).toHaveText('Connected');
  const timestamp = page.getByText(/Polling every 3s · Updated/);
  expect(
    await timestamp.evaluate(
      (element) => element.closest('output, [role="status"], [aria-live]') === null,
    ),
  ).toBe(true);
  const before = await timestamp.textContent();
  const initialRequests = requests;
  await page.clock.runFor(3100);
  await expect.poll(() => requests).toBeGreaterThan(initialRequests);
  await expect(timestamp).not.toHaveText(before ?? '');
  await expect(status).toHaveText('Connected');
});

test('shows unknown paths in the workspace shell and clears the connection when leaving workspace routes', async ({
  page,
}, testInfo) => {
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({
      json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] },
    }),
  );
  await page.goto('/missing-view');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Workspace sidebar' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Workspace', exact: true })).toBeVisible();
  await expect(page.locator('nav [aria-current="page"]')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('not-found-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('not-found-mobile.png'), fullPage: true });
  await page.getByRole('link', { name: 'Return to Projects', exact: true }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await expect(page.locator('.connection-bar')).toHaveCount(0);
  await page.goForward();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
});

test('keeps exact approvals visible and fails closed across expiry, incarnation changes, and connection loss', async ({
  page,
}) => {
  const now = new Date('2026-10-24T12:00:00Z');
  await page.clock.install({ time: now });
  const state: WorkspaceState = {
    projects: [
      {
        id: 'project-1',
        name: 'Review project',
        path: '/srv/review',
        instructions: '',
        createdAt: now.toISOString(),
      },
    ],
    sessions: [
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Review session',
        createdAt: now.toISOString(),
      },
    ],
    runs: [
      {
        id: 'run-1',
        sessionId: 'session-1',
        runtime: 'claude',
        status: 'running',
        incarnationId: 'inc-1',
        createdAt: now.toISOString(),
      },
    ],
    approvals: [
      {
        id: 'approval-1',
        runId: 'run-1',
        incarnationId: 'inc-1',
        requestId: 'request-1',
        fingerprint: 'exact-fingerprint',
        operation: {
          command: 'git status',
          path: '/srv/review',
          note: '<script>untrusted</script>',
        },
        status: 'pending',
        expiresAt: '2026-10-24T13:00:00Z',
        consumedAt: null,
        createdAt: now.toISOString(),
      },
    ],
    activity: [],
  };
  let disconnected = false;
  let rejectDecision = true;
  const decisions: unknown[] = [];
  await page.route('**/api/v1/state', (route) =>
    route.fulfill(
      disconnected ? { status: 503, json: { error: 'Engine unavailable' } } : { json: state },
    ),
  );
  await page.route('**/api/v1/approvals/*/decision', async (route) => {
    decisions.push(route.request().postDataJSON());
    if (rejectDecision)
      await route.fulfill({ status: 409, json: { error: 'Approval identity mismatch' } });
    else {
      if (state.approvals[0]) state.approvals[0].status = 'approved';
      await route.fulfill({ json: state.approvals[0] });
    }
  });
  await page.goto('/inbox');
  const approve = page.getByRole('button', { name: 'Approve exact request' });
  const deny = page.getByRole('button', { name: 'Deny', exact: true });
  await expect(approve).toBeEnabled();
  await expect(page.locator('pre')).toContainText('git status');
  await expect(page.locator('pre')).toContainText('<script>untrusted</script>');
  await expect(page.getByText('Review project / Review session')).toBeVisible();
  await approve.click();
  await expect(page.getByRole('alert')).toContainText('Approval identity mismatch');
  expect(decisions).toEqual([
    {
      runId: 'run-1',
      incarnationId: 'inc-1',
      fingerprint: 'exact-fingerprint',
      decision: 'approve',
    },
  ]);
  disconnected = true;
  await engineAction(page, 'Refresh');
  await expect(page.getByRole('alert').first()).toContainText('last received state');
  await expect(approve).toBeDisabled();
  await expect(deny).toBeDisabled();
  disconnected = false;
  if (state.runs[0]) state.runs[0].incarnationId = 'inc-2';
  await engineAction(page, 'Refresh');
  await expect(page.getByText('Stale runner incarnation', { exact: true })).toBeVisible();
  await expect(approve).toBeDisabled();
  if (state.runs[0]) state.runs[0].incarnationId = 'inc-1';
  if (state.approvals[0]) state.approvals[0].status = 'invalidated';
  await engineAction(page, 'Refresh');
  await expect(page.getByText('Request invalidated', { exact: true })).toBeVisible();
  await expect(approve).toBeDisabled();
  await expect(deny).toBeDisabled();
  if (state.approvals[0]) state.approvals[0].status = 'pending';
  await engineAction(page, 'Refresh');
  await expect(approve).toBeEnabled();
  // Move the wall clock without firing the inbox timer: submit must recheck expiry itself.
  await page.clock.setSystemTime(new Date('2026-10-24T13:00:00Z'));
  await approve.click();
  expect(decisions).toHaveLength(1);
  await engineAction(page, 'Refresh');
  await page.clock.runFor(1000);
  await expect(page.getByText('Request expired', { exact: true })).toBeVisible();
  await expect(approve).toBeDisabled();
  if (state.approvals[0]) state.approvals[0].expiresAt = '2026-10-25T13:00:00Z';
  rejectDecision = false;
  await engineAction(page, 'Refresh');
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect(page.getByText('Request approved', { exact: true })).toBeVisible();
  await expect(approve).toBeDisabled();
  await expect(deny).toBeDisabled();
});
