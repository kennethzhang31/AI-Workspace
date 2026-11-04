import { expect, test } from '@playwright/test';

test('home uses the workspace shell and links to Projects and back', async ({ page }) => {
  const stateRequests: string[] = [];
  await page.route('**/api/v1/state', (route) => {
    stateRequests.push(route.request().url());
    return route.fulfill({
      json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] },
    });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Workspace');
  const openProjects = page.getByRole('link', { name: /^Open projects/ });
  await expect(openProjects).toHaveAttribute('href', '/project');
  await expect(
    page.getByText('No projects yet. Open projects to create your first project.'),
  ).toBeVisible();
  expect(stateRequests.length).toBeGreaterThan(0);
  await expect(page.getByRole('link', { name: 'Home', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await openProjects.click();
  await expect(page).toHaveURL(/\/project$/);
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create a project', exact: true })).toBeVisible();
  // The Home dashboard is not part of the project pages.
  await expect(page.locator('.home-dashboard')).toHaveCount(0);
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(openProjects).toBeVisible();
});

test('home displays real projects and opens their overview', async ({ page }) => {
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({
      json: {
        projects: [
          {
            id: 'recent',
            name: 'Recent work',
            path: '/repo',
            instructions: '',
            createdAt: '2026-10-28T12:00:00Z',
          },
        ],
        sessions: [],
        runs: [],
        approvals: [],
        activity: [],
      },
    }),
  );
  await page.goto('/');
  await page.getByRole('link', { name: 'Recent work', exact: true }).click();
  await expect(page).toHaveURL(/\/project\/recent$/);
  await expect(page.getByRole('heading', { name: 'Recent work', exact: true })).toBeVisible();
});

test('direct project entry retains the workspace', async ({ page }) => {
  await page.route('**/api/v1/state', (route) =>
    route.fulfill({
      json: { projects: [], sessions: [], runs: [], approvals: [], activity: [] },
    }),
  );
  await page.goto('/project');
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create a project', exact: true })).toBeVisible();
  await expect(page.locator('.home-dashboard')).toHaveCount(0);
  const logo = page.getByRole('link', { name: 'aw AI Workspace', exact: true });
  await expect(logo).toHaveAttribute('href', '/');
  await logo.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Workspace', exact: true })).toBeVisible();
});
