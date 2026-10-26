import type { Approval, Run, WorkspaceState } from '@ai-workspace/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, approvalBlockReason, createApi } from './api';

const now = Date.parse('2026-10-24T12:00:00Z');
const run: Run = {
  id: 'run-1',
  sessionId: 'session-1',
  runtime: 'claude',
  status: 'running',
  incarnationId: 'inc-1',
  createdAt: '2026-10-24T11:00:00Z',
};
const approval: Approval = {
  id: 'approval-1',
  runId: run.id,
  incarnationId: 'inc-1',
  requestId: 'request-1',
  fingerprint: 'sha256:exact-request',
  operation: { tool: 'shell', arguments: { command: 'git status' } },
  expiresAt: '2026-10-24T13:00:00Z',
  status: 'pending',
  consumedAt: null,
  createdAt: run.createdAt,
};

afterEach(() => vi.unstubAllGlobals());

it('requests native selection with protected cancellable POST and explains a stale engine', async () => {
  const result = { status: 'selected', path: '/a & b' };
  const fetcher = vi.fn().mockImplementation(() => Promise.resolve(Response.json(result)));
  vi.stubGlobal('fetch', fetcher);
  const signal = new AbortController().signal;
  await expect(createApi().selectDirectory('/a & b', signal)).resolves.toEqual(result);
  expect(fetcher).toHaveBeenCalledWith(
    '/api/v1/directories/select',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ path: '/a & b' }),
      signal,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    }),
  );
  await createApi().selectDirectory(undefined, signal);
  expect(fetcher).toHaveBeenLastCalledWith(
    '/api/v1/directories/select',
    expect.objectContaining({ body: '{}' }),
  );
  fetcher.mockResolvedValue(Response.json({ error: 'Not found' }, { status: 404 }));
  await expect(createApi().selectDirectory(undefined, signal)).rejects.toThrow(
    'Restart the updated workstation engine',
  );
});

describe('runtime configuration boundary', () => {
  it.each([true, false])(
    'accepts exact tools-disabled runtime availability (%s)',
    async (enabled) => {
      const config = { codex: { enabled, mode: 'text-only' }, claude: { enabled: false } };
      const fetcher = vi.fn().mockResolvedValue(Response.json(config));
      vi.stubGlobal('fetch', fetcher);
      const signal = new AbortController().signal;
      await expect(createApi().runtimeConfig(signal)).resolves.toEqual(config);
      expect(fetcher).toHaveBeenCalledWith(
        '/api/v1/runtime/config',
        expect.objectContaining({ headers: {}, credentials: 'omit', signal }),
      );
    },
  );
  it.each([
    null,
    {},
    { codex: { enabled: true } },
    { codex: { enabled: true, mode: 'coding' }, claude: { enabled: false } },
    { codex: { enabled: 'true', mode: 'text-only' }, claude: { enabled: false } },
    { codex: { enabled: true, mode: 'text-only' }, claude: { enabled: true } },
    { codex: { enabled: true, mode: 'text-only', token: 'private' }, claude: { enabled: false } },
    { codex: { enabled: true, mode: 'text-only' }, claude: { enabled: false }, token: 'private' },
  ])('rejects invalid or overbroad availability without exposing contents', async (config) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(config)));
    await expect(createApi().runtimeConfig()).rejects.toThrow(
      'Runtime configuration unavailable. Refresh to retry.',
    );
  });
  it('does not expose engine configuration errors or raw network failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ error: 'private' }, { status: 503 }))
        .mockRejectedValueOnce(new Error('private')),
    );
    await expect(createApi().runtimeConfig()).rejects.toMatchObject({
      status: 503,
      message: 'Runtime configuration unavailable (HTTP 503). Refresh to retry.',
    });
    await expect(createApi().runtimeConfig()).rejects.toThrow(
      'Runtime configuration unavailable. Refresh to retry.',
    );
  });
});

describe('repository configuration boundary', () => {
  it.each([true, false])('accepts exact repository runtime availability (%s)', async (enabled) => {
    const config = { enabled, runtimes: ['claude', 'codex'] };
    const fetcher = vi.fn().mockResolvedValue(Response.json(config));
    vi.stubGlobal('fetch', fetcher);
    await expect(createApi().repositoryConfig()).resolves.toEqual(config);
    expect(fetcher).toHaveBeenCalledWith(
      '/api/v1/repository/config',
      expect.objectContaining({ credentials: 'omit', headers: {} }),
    );
  });
  it.each([
    null,
    {},
    { enabled: 'true', runtimes: ['claude', 'codex'] },
    { enabled: true, runtimes: ['codex'] },
    { enabled: true, runtimes: ['codex', 'claude'] },
    { enabled: true, runtimes: ['claude', 'codex'], token: 'private' },
  ])('rejects malformed repository capability without exposing contents', async (config) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(config)));
    await expect(createApi().repositoryConfig()).rejects.toThrow(
      'Repository configuration unavailable. Refresh to retry.',
    );
  });
  it('does not expose private engine failure details for repository configuration', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'private' }, { status: 503 })),
    );
    await expect(createApi().repositoryConfig()).rejects.toMatchObject({
      status: 503,
      message: 'Runtime configuration unavailable (HTTP 503). Refresh to retry.',
    });
  });
});

describe('Chat configuration boundary', () => {
  it.each([
    null,
    {},
    { available: 'true', models: ['model'] },
    { available: true },
    { available: true, models: [] },
    { available: true, models: [42] },
    { available: true, models: [''] },
    { available: true, models: ['model'], apiKey: 'private-provider-value' },
    { available: false, models: [], baseUrl: 'private-provider-value' },
  ])('rejects invalid public config without exposing values: %j', async (data) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(data)));
    await expect(createApi().chatConfig()).rejects.toThrow(
      'Engine returned invalid Chat configuration. Check the engine connection and retry.',
    );
  });

  it.each([404, 401, 502])('uses safe status-only errors for HTTP %s', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'private-provider-value' }, { status })),
    );
    await expect(createApi().chatConfig()).rejects.toMatchObject({
      name: 'ApiError',
      status,
      message: expect.not.stringContaining('private-provider-value'),
    });
  });

  it('validates public config without browser auth and preserves cancellation options', async () => {
    const data = { available: true, models: ['model'] };
    const fetcher = vi.fn().mockResolvedValue(Response.json(data));
    vi.stubGlobal('fetch', fetcher);
    const signal = new AbortController().signal;
    await expect(createApi().chatConfig(signal)).resolves.toEqual(data);
    expect(fetcher).toHaveBeenCalledWith(
      '/api/v1/chat/config',
      expect.objectContaining({
        headers: {},
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal,
      }),
    );
  });

  it('accepts an honestly unconfigured provider', async () => {
    const data = { available: false, models: [] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(data)));
    await expect(createApi().chatConfig()).resolves.toEqual(data);
  });

  it.each(['<html>private-provider-value</html>', '{"available":'])(
    'rejects non-JSON/malformed JSON safely',
    async (body) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
      await expect(createApi().chatConfig()).rejects.toThrow(
        'Engine returned invalid Chat configuration.',
      );
    },
  );

  it('reports network failures without forwarding thrown details', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('private-provider-value')));
    await expect(createApi().chatConfig()).rejects.toThrow(
      'Cannot reach the engine to load Chat configuration. Check the engine connection and retry.',
    );
  });

  it('preserves cancellation for connection teardown', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(controller.signal.reason));
    await expect(createApi().chatConfig(controller.signal)).rejects.toBe(controller.signal.reason);
  });
});

describe('engine API boundary', () => {
  it('uses a same-origin API path without browser credentials, with cancellation', async () => {
    const state: WorkspaceState = {
      projects: [],
      sessions: [],
      runs: [],
      approvals: [],
      activity: [],
    };
    const fetcher = vi.fn().mockResolvedValue(Response.json(state));
    vi.stubGlobal('fetch', fetcher);
    const signal = new AbortController().signal;
    expect(await createApi().state(signal)).toEqual(state);
    expect(fetcher).toHaveBeenCalledWith(
      '/api/v1/state',
      expect.objectContaining({
        method: 'GET',
        headers: {},
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal,
      }),
    );
  });

  it('posts only the exact approval identity and decision, excluding operation data', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ ...approval, status: 'approved' }));
    vi.stubGlobal('fetch', fetcher);
    await createApi().execute({ kind: 'decision', approval, decision: 'approve' });
    expect(fetcher).toHaveBeenCalledWith(
      '/api/v1/approvals/approval-1/decision',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          runId: run.id,
          incarnationId: 'inc-1',
          fingerprint: approval.fingerprint,
          decision: 'approve',
        }),
      }),
    );
  });

  it.each([
    [
      { kind: 'project', name: 'Workspace', path: '/srv/workspace' },
      '/api/v1/projects',
      { name: 'Workspace', path: '/srv/workspace' },
    ],
    [
      { kind: 'project', name: 'Container', path: null, instructions: 'DB only' },
      '/api/v1/projects',
      { name: 'Container', path: null, instructions: 'DB only' },
    ],
    [
      { kind: 'projectSettings', projectId: 'project-1', path: null, instructions: '' },
      '/api/v1/projects/project-1/settings',
      { path: null, instructions: '' },
    ],
    [
      { kind: 'projectSettings', projectId: 'project-1', instructions: 'Instructions only' },
      '/api/v1/projects/project-1/settings',
      { instructions: 'Instructions only' },
    ],
    [
      { kind: 'session', projectId: 'project-1', title: 'Inspect' },
      '/api/v1/sessions',
      { projectId: 'project-1', title: 'Inspect' },
    ],
    [
      { kind: 'run', sessionId: 'session-1', runtime: 'codex' },
      '/api/v1/runs',
      { sessionId: 'session-1', runtime: 'codex' },
    ],
    [
      { kind: 'managedRun', sessionId: 'session-1', prompt: 'Explain the plan' },
      '/api/v1/managed-runs',
      { sessionId: 'session-1', prompt: 'Explain the plan' },
    ],
    [
      {
        kind: 'managedRun',
        sessionId: 'session-1',
        prompt: 'Read and edit',
        runtime: 'claude',
        mode: 'repository',
      },
      '/api/v1/managed-runs',
      { sessionId: 'session-1', prompt: 'Read and edit', runtime: 'claude', mode: 'repository' },
    ],
    [{ kind: 'cancelRun', runId: 'run/unsafe' }, '/api/v1/runs/run%2Funsafe/cancel', {}],
  ] as const)('sends %s to its narrow API endpoint', async (command, path, body) => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ id: 'created' }));
    vi.stubGlobal('fetch', fetcher);
    await createApi().execute(command);
    expect(fetcher).toHaveBeenCalledWith(
      path,
      expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
    );
  });

  it('preserves engine errors and handles non-JSON proxy failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ error: 'Approval identity mismatch' }, { status: 409 }),
        )
        .mockResolvedValueOnce(new Response('Bad gateway', { status: 502 })),
    );
    const api = createApi();
    await expect(api.state()).rejects.toMatchObject({
      status: 409,
      message: 'Approval identity mismatch',
    });
    await expect(api.state()).rejects.toEqual(new ApiError(502, 'Engine request failed (502)'));
  });
});

describe('approval eligibility fails closed', () => {
  it('blocks consumed requests even if an old pending status is supplied', () => {
    expect(
      approvalBlockReason({ ...approval, consumedAt: new Date(now).toISOString() }, [run], now),
    ).toBe('Request consumed');
  });
  it('allows only a pending, unexpired request bound to the active incarnation', () => {
    expect(approvalBlockReason(approval, [run], now)).toBeNull();
    expect(approvalBlockReason(approval, [], now)).toBe('Stale runner incarnation');
    expect(approvalBlockReason(approval, [{ ...run, incarnationId: 'new-incarnation' }], now)).toBe(
      'Stale runner incarnation',
    );
  });
  it.each([
    'created',
    'cancelPending',
    'cancelled',
    'completed',
    'failed',
    'runtimeUnavailable',
  ] as const)('blocks a %s run', (status) => {
    expect(approvalBlockReason(approval, [{ ...run, status }], now)).toBe('Run is not active');
  });
  it.each(['approved', 'denied', 'invalidated'] as const)('blocks a %s request', (status) => {
    expect(approvalBlockReason({ ...approval, status }, [run], now)).toBe(`Request ${status}`);
  });
  it('expires at the exact boundary and rejects malformed timestamps', () => {
    expect(approvalBlockReason(approval, [run], Date.parse(approval.expiresAt))).toBe(
      'Request expired',
    );
    expect(approvalBlockReason({ ...approval, expiresAt: 'not-a-date' }, [run], now)).toBe(
      'Request expired',
    );
  });
});
