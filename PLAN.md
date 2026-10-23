# AI Workspace Plan

Updated: 2026-10-23
Status: design agreed in discussion. No application exists yet. Phase 0
acceptance tests are pending; earlier preliminary probes are not validated proof.

## Product

- One desktop workspace combining Odysseus (dashboard, chat, research,
  artifacts, cron), LabDeck (coding projects, prompts, changes, previews) and
  Waystation (persistent named sessions).
- OpenCode agents do the work, with multiple providers and models. We do not
  rebuild the agent loop.
- OpenCode is a pinned upstream dependency, not a fork. Check its license before
  reusing anything; patch upstream minimally, only for a proven unsupported need.

## Stack

- Client: Tauri 2, React + TypeScript, Vite, Tailwind, shadcn/ui, TanStack Query.
  Desktop is primary, running locally, Linux first. A responsive phone client
  may come later, over a private VPN with authenticated HTTPS.
- Engine: Python FastAPI on its own Python runtime.
- Bridge/supervisor: uses a client generated from the pinned OpenAPI spec, plus
  a narrow, tested SSE layer.
- Storage: SQLite (WAL) on a local disk on the same host; SQLAlchemy Core with
  explicit transactions; Alembic migrations; artifacts on the filesystem.

## Ownership and processes

- OpenCode store: native sessions, messages, context, tools, subagents and
  permission enforcement.
- Workstation store: intent, tasks, audit, captured events, processes, artifact
  refs, native generation/session IDs. It logs native activity; it does not
  rebuild OpenCode internals. Native replay is not guaranteed.
- Captured output is coalesced. Engine and bridge exchange commands only through
  shared SQLite; neither calls the other directly or controls its lifecycle.
- Separate systemd units for the engine, the bridge, each private OpenCode
  instance and each project process. They are not children, so they should
  survive restarts (subject to Phase 0).
- A generation identifies one OpenCode instance invocation. Engine/bridge
  restarts preserve it; a native restart creates a new one.
- One OpenCode instance per project if worktree handling and native identity
  check out; otherwise fall back to a smaller scope.
- Each instance: loopback auth; isolated config/data/state; no unsupported
  external TUI attachments. Inherited global config and project/worktree
  configs/plugins are blocked, and the block verified. Host credentials use
  minimal, supported methods only.

## Concepts

- Provider route, runtime, profile, session, task, run (one attempt), project
  process.
- Profiles (assistant, planner, builder, reviewer, researcher) set model, tools,
  skills, permissions and limits. Each run snapshots its profile.
- Native subagents now; host-managed team tasks later, with one orchestration
  owner.

## Chat vs Work (same conversation UI)

| Aspect | Chat | Work |
|---|---|---|
| Repo | None (scratch instance) | Assigned repo |
| Edit/shell/delegation/workstation mutations | Denied | Per permissions |
| Tools | Explicit, tested allowlist | Profile tools |
| Reads | Scoped; optional search per policy | Repo scope |
| Unverified reads | Denied; attachments inline or direct-provider fallback | n/a |

- Chat→Work is an explicit escalation, with a new session or handoff if needed.
  Switching to Chat does not stop active work. General chat is first-class (1b).

## Processes, previews, isolation

- Managed dev servers/watchers have their own lifecycle, separate from finite
  agent attempts: logs, ports, readiness, URL, stop/restart. Worktrees are kept
  while referenced.
- Single writer by default; isolated parallel worktrees are opt-in. Integration
  needs approval and uses exact revisions. Non-Git projects are not forced into Git.
- Untrusted previews open in the system browser on loopback at first, with no
  Tauri IPC and no credentials; later, a distinct authenticated origin. A
  terminal comes later, as a WebSocket exception.

## Workstation tools

- MCP vs custom tools: decided in Phase 0. Native tools stay unchanged.
- Small surface: recipe discovery/status, process start/stop, logs, artifacts;
  review later.
- Recipes are human-approved and immutable, with the hash stored outside the
  writable repo; restarts use the snapshot. Limitation: repo scripts stay mutable.
- Scope derives from the authenticated session/tool ID with a per-instance MCP
  identity; if unverified, fall back to a smaller scope or trusted correlation.
  Mutating tools fail closed without a trusted native call/adapter ID.
- Host keys let transport retry the same call; new calls are distinct. Starting
  a recipe with an active process returns it or a conflict. Unknown outcomes are
  never auto-retried.
- Stop only verified, owned processes, never by raw PID. Log redaction of
  sensitive data is best effort.

## Approvals, state, safety

- An approval covers one exact native request in one generation, or a
  workstation human recipe/merge action. It is operation-scoped, expires, is
  one-shot, and never allows something OpenCode denied.
- State and event writes are transactional, with CAS, leases and fencing.
- Cancellation stays pending until termination is confirmed. Until then the run
  may still cause effects. Unknown side-effect outcomes are never automatically
  re-executed.
- OS separation of the agent from the DB and secrets is required before any
  powerful shell. No sandbox claims based on hooks, MCP or worktrees.
- Usage comes from the runtime; unknown or estimated values are labeled.
  Budgets are soft, with no hard cap.

## Phase 0 (2 focused engineering days)

Output: a short matrix marking each item confirmed, fallback or blocked, with
evidence (version, commands, date) and retained tests. No open-ended docs.

1. Pin exact version, checksum, license, spec.
2. Health, sessions, events, reconnect, abort.
3. Model selection, auth, usage.
4. Chat allowlist, scoped reads, isolation including repo config override.
5. MCP/native tool identity; listing a real pending permission after a
   same-generation reconnect.
6. Worktree: the target the tool actually acts on.
7. Generated client; systemd survival; OS separation.

Pending requests after a generation restart, or with missing state, fail closed.
No assumptions about lost state unless a test covers it.

## Phases

- **1a:** One repo, one session, approvals, diffs, managed recipe preview.
  Proof: the agent finishes and the preview keeps running. Easy same-generation
  resync. Cost display.
- **1b:** Chat, files, profiles.
- **2:** Hard recovery: lost native state, stale owner, unknown effects.
- **3:** Teams, research, cron, remote access, other runtimes.

## Manual verification (pending; nothing claimed as tested)

| Check | Expected | Status |
|---|---|---|
| OpenCode version, checksum, license pinned | Recorded and matching | Pending |
| Global + project/worktree config/plugins ignored | Nothing inherited | Pending |
| Chat edit/shell/delegation/workstation mutation/unscoped reads | Denied | Pending |
| Pending permission after same-gen reconnect | Listed | Pending |
| Mutating tool without trusted ID | Fails closed | Pending |
| Engine/bridge restart | Instances and processes keep running | Pending |
| Agent run ends | Preview URL still serves | Pending |
| Cancel before confirmation | Shown as pending, not stopped; effects may continue until confirmed | Pending |

## References (existing, not re-inspected)

- Odysseus: https://github.com/odysseus-dev/odysseus/tree/main
- LabDeck local reference: /srv/data/repos/igvi-lab-deck/
- Waystation local reference (inspiration for named sessions): /srv/data/repos/Waystation/
- Opencode: https://github.com/anomalyco/opencode