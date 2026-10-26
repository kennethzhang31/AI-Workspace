# Runner transport and managed host

The original delivery CLI below remains transport-only. The separate
`src/host-main.ts` entrypoint now hosts the pinned tools-disabled Codex adapter
inside a verified systemd unit, using private supervisor descriptors and the same
outbox. It is launched by `packages/supervisor`, never as an engine child. See
[managed setup](../../docs/managed-codex-setup.md) and
[qualification evidence](../../docs/evidence/managed-codex.md). No coding tools,
approval callbacks or native transcript resumption are enabled.

The exported `RunnerClient` and `RunnerOutbox` are durable local transport. They
never launch runtimes, processes, operations or effects. Approval observations do not consume decisions
or grant permission to execute anything.

`consumeApproval(requestId, fingerprint)` claims a committed exact approval once through
the scoped runner credential. It sends one bounded POST, never queues it in the outbox,
and never retries automatically. The strict receipt binds scope, request, fingerprint,
expiry and consumption time. Dates must be UTC in 2000–2099; consumption must fall
within the local request interval and the receipt must still be unexpired after reading.
This assumes a coherent loopback-host clock; clock changes can fail closed after commit.
All malformed, mismatched, non-2xx, network and timeout outcomes throw `RunnerTransportError`.

This is **at-most-once grant**, not exactly-once effects. The engine atomically records
consumption and one identity-only audit. A committed claim can be spent even when its
successful response is lost: subsequent calls get 409, and observations become
`unavailable/consumed`. Consumption does not prove an effect occurred. Future adapters
must execute only on the first successful consume response and must never automatically
retry uncertain consumption or effects. There is no callback, execution, or local effect
journal here. The replayable message-delivery rules below do not apply to consumption.

```ts
import { RunnerClient, RunnerOutbox } from '@ai-workspace/runner';

const scope = { runId, incarnationId }; // engine-issued UUIDs
const outbox = new RunnerOutbox({ filename: '/private/runner/outbox.sqlite', scope });
outbox.enqueue({ type: 'event', event: { kind: 'progress', data: { step: 1 } } });
const client = new RunnerClient({ engineUrl: 'http://127.0.0.1:3001', token, scope });
try {
  const result = await outbox.deliver(client, { maxMessages: 256, deadlineMs: 30_000 });
} finally {
  outbox.close();
}
```

Enqueue commits synchronously with SQLite `synchronous=FULL` before returning.
Messages are validated, serialized snapshots. Scope, capacities, and monotonic
sequence state are pinned in metadata. Reopening with different options fails.
`RunnerOutbox.openExisting(filename)` loads these options without creating a DB.
The caller must supply a trusted private parent directory. New DBs are created
owner-only (0600), without changing process umask; nonregular files, symlinks,
foreign owners, and group/other permissions are refused.

Defaults: 256 pending messages, 1 MiB total serialized UTF-8 message bytes, 512
SQLite pages. Individual serialized envelopes are at most 16 KiB. SQLite page
size is normally 4096 bytes: the main DB is then bounded at 2 MiB. DELETE journal
mode avoids a growing WAL; a rollback journal can temporarily occupy approximately
one additional database worth of pages plus SQLite journal headers. Reserve at
least twice the main DB limit plus journal header/filesystem overhead. The page
limit applies to the main file, not this temporary journal. Cache is 256 KiB;
`journal_size_limit=0` and DELETE remove the journal after commits. Full storage,
logical limits, read-only storage, and corruption fail as `OutboxUnavailable`.

Drains are finite (defaults: 256 messages, 30 seconds total), oldest first, with
one network attempt per record. They stop at the first failure and retain that
record. Timeout covers response headers and bounded response-body reading.
An engine commit followed by a lost response is replayed on the next caller
attempt; a validated duplicate receipt removes the local record once. Each send
holds a SQLite immediate transaction until its receipt/delete commits, preventing
other connections from delivering or enqueueing out of order; contenders fail
closed immediately. A second drain on the same instance is refused. Do not close
an instance during delivery. A failed drain can have committed earlier receipts;
inspect `pendingCount` before retrying. No automatic retry occurs.

Only HTTP loopback origins are accepted, with no URL credentials, path, query,
or fragment. Redirects fail. Responses are incrementally limited to 64 KiB and
strictly validated against scope and message identity. Errors never include
credentials or response payloads. `observeApproval(requestId, fingerprint)` also
verifies request identity, SHA-256 fingerprint and expiry; stale observations
return `unavailable/expired`, malformed or offline observations throw.
Consumed observations retain `unavailable/consumed` even after expiry.

## Deliver existing records

```sh
AI_WORKSPACE_RUNNER_TOKEN=... npx --yes pnpm@10.28.2 --filter @ai-workspace/runner deliver --db /private/runner/outbox.sqlite --engine http://127.0.0.1:3001
```

Only `--db` and `--engine` are accepted, once each. Scope is loaded from existing
metadata; the command never provisions a DB or enqueues records. The dedicated
runner credential is read only from `AI_WORKSPACE_RUNNER_TOKEN`. Output contains
delivery counts only. Pending messages or any failure produce nonzero exit;
SIGINT/SIGTERM abort the current request, roll back its deletion, and close SQLite.
Repeated invocations are explicit caller retries, not a background service.
