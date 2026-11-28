import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createApp } from '../src/index.js';

const supervisorToken = 'a'.repeat(64);
let directory: string, store: Store, sessionId: string;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aiws-managed-http-'));
  store = new Store(join(directory, 'main.sqlite'));
  const project = await store.createProject({ name: 'Managed', instructions: 'Saved context' });
  sessionId = store.createSession({ projectId: project.id, title: 'Text task' }).id;
  app = createApp({ store, supervisorToken });
});
afterEach(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});
function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Host: 'localhost',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
it('keeps supervisor provisioning distinct from public and runner authority', async () => {
  const response = await request('/api/v1/managed-runs', {
    sessionId,
    prompt: 'Private task text',
  });
  expect(response.status).toBe(201);
  const run = await response.json();
  expect(run.status).toBe('created');
  const path = '/supervisor/v1/jobs';
  for (const Authorization of ['', 'Bearer wrong'])
    expect((await request(path, undefined, { Authorization })).status).toBe(401);
  const auth = { Authorization: `Bearer ${supervisorToken}` };
  for (const Origin of ['', 'null', 'http://127.0.0.1:3001'])
    expect((await request(path, undefined, { ...auth, Origin })).status).toBe(401);
  expect((await request(path, undefined, { ...auth, Host: 'evil.example' })).status).toBe(401);
  expect((await request('/api/v1/state', undefined, auth)).status).toBe(401);
  expect((await request('/runner/v1/messages', {}, auth)).status).toBe(401);
  const { jobs } = await (await request(path, undefined, auth)).json();
  const job = jobs[0];
  const registration = {
    incarnationId: job.incarnationId,
    unitName: job.unitName,
    invocationId: 'b'.repeat(32),
  };
  const register = `/supervisor/v1/jobs/${run.id}/register`;
  expect((await request(register, registration)).status).toBe(401);
  expect(
    (await request(register, { ...registration, unitName: 'arbitrary.service' }, auth)).status,
  ).toBe(409);
  const registered = await request(register, registration, auth);
  expect(registered.status).toBe(201);
  const credential = await registered.json();
  expect(credential.token).toMatch(/^aw_runner_[a-f0-9]{64}$/);
  expect((await request(register, registration, auth)).status).toBe(409);
  expect(
    (await request(path, undefined, { Authorization: `Bearer ${credential.token}` })).status,
  ).toBe(401);
  const state = JSON.stringify(await (await request('/api/v1/state')).json());
  expect(state).not.toContain(supervisorToken);
  expect(state).not.toContain(credential.token);
  expect(state).not.toContain('Private task text');
  expect(
    (
      await request(
        `/supervisor/v1/jobs/${run.id}/lost`,
        {
          incarnationId: job.incarnationId,
          invocationId: registration.invocationId,
          reason: 'runnerLost',
        },
        auth,
      )
    ).status,
  ).toBe(200);
  expect(store.state().runs[0]?.status).toBe('failed');
  expect(store.state().activity.some((event) => event.type === 'run.interrupted')).toBe(true);
});
it('requires explicit configuration and strict public task bounds', async () => {
  const disabled = createApp({ store });
  expect(
    (
      await disabled.request('/api/v1/managed-runs', {
        method: 'POST',
        headers: { Host: 'localhost', 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, prompt: 'Task' }),
      })
    ).status,
  ).toBe(503);
  expect(await (await request('/api/v1/runtime/config')).json()).toEqual({
    codex: { enabled: true, mode: 'text-only' },
    claude: { enabled: false },
  });
  for (const body of [
    { sessionId, prompt: '' },
    { sessionId, prompt: 'x'.repeat(8001) },
    { sessionId, prompt: 'Task', runtime: 'unknown' },
    { sessionId, prompt: 'Task', command: 'sh' },
  ])
    expect((await request('/api/v1/managed-runs', body)).status).toBe(400);
  expect(() => createApp({ store, supervisorToken: 'short' })).toThrow();
});
