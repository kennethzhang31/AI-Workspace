# AI Workspace

A local-first workspace for research and software work. The architecture and delivery goals are in [PLAN.md](PLAN.md). This repository starts **Phase 1 with the Build coordination foundation**; it is not a complete Phase 1 delivery.

## What works

- TypeScript / Node 22 pnpm workspace with Biome, Vitest, and Playwright.
- Loopback-only Hono engine with Host/Origin guards and replayable activity SSE; browser access needs no token.
- SQLite WAL, full synchronous writes, official Drizzle migrations, and typed schema/read models. The engine is the sole application database writer.
- Persistent projects, sessions, and sequential run-attempt coordination.
- Internal exact approval requests bound to request ID, run attempt, incarnation, operation fingerprint, and expiry; stale requests fail closed.
- Internal ordered runner-event ingestion with transactional receipts, exact duplicate detection, and cancellation-race handling.
- Bounded runner-local SQLite outbox and a separate run/incarnation-scoped HTTP protocol for ordered event/approval delivery, read-only decision observation, and durable at-most-once approval consumption.
- React/Vite/Tailwind project workspace with TanStack Query and Router: project/session creation, unavailable-attempt history, activity, and exact approval review.
- Standalone Chat alongside Projects: saved conversations, streaming plain-text replies, configured model selection, Stop, and project association. This bounded direct-API slice is pulled forward from Phase 3.
- Read-only skills inventory from Claude Code and Codex folders (personal, and per project), with a `/` picker in the session composer. A picked skill is checked against a fresh scan before the turn and fails closed when it is missing, invalid, ambiguous, changed, or not offered by the runtime. Nothing installs, edits, or enables skills. Runner-hosted sessions carry a picked skill to the runner unit; a runner unit that predates skills cannot parse that command and stalls its whole command poll (stop included), so restart runner units after upgrading before picking skills there. Not guarded yet.
- Opt-in managed Codex text tasks: immutable task/context snapshots, authenticated supervisor dispatch, independently managed systemd runners, streamed durable output, Stop and explicit interrupted/unknown outcomes. Repository tools and effectful approvals remain disabled.

Managed execution is **disabled by default**. With the private supervisor configuration present, the session workbench can submit an independent Codex text task through `/api/v1/managed-runs`; see [managed setup](docs/managed-codex-setup.md) and [qualification evidence](docs/evidence/managed-codex.md). The existing diagnostics endpoint `/api/v1/runs` still records `runtimeUnavailable`. The private `/supervisor/v1` role verifies exact planned identities and issues scoped runner credentials only after the trusted supervisor verifies the systemd invocation. Neither public routes nor runner credentials can provision authority. The Approvals list remains empty for the tools-disabled profile.

Both installed structured runtimes have now passed [personal subscription smoke tests](docs/evidence/personal-runtime-smoke.md): Claude Agent SDK with the owner's Claude Pro login, and Codex app-server with ChatGPT login. The tested Claude configuration advertised no tools and rejected the file-writing probe by exposing none; the Codex turn also used no tools. These are direct runtime tests, not in-app adapters or approval/recovery qualification. Normal app checks do not consume model quota.

The [baseline matrix](docs/evidence/runtime-baseline.md) retains the documentation qualifications: Anthropic restricts offering subscription login in third-party products without prior approval, which is distinct from this personal-use technical test; Codex app-server is documented as experimental. Neither runtime has passed the full lifecycle/recovery gates yet.

## Run locally

Use Node **22.12 or later within the 22.x line** and pnpm **10.28.2**:

```bash
corepack enable
corepack prepare pnpm@10.28.2 --activate
pnpm install --frozen-lockfile
pnpm dev
```

If Corepack is unavailable or broken, use `npx --yes pnpm@10.28.2` in place of `pnpm` (including for installation).

Open **http://127.0.0.1:5173**. The browser connects automatically to the local engine, including after reload; there is no token form, browser Authorization header, or `AI_WORKSPACE_TOKEN` requirement. The engine listens on **127.0.0.1:3001**; Vite binds **127.0.0.1** and proxies only `/api` to it. No vendor credentials are needed for project coordination.

Projects are persistent organizational containers with a required name, optional existing absolute directory on the workstation, and optional project instructions (up to 8,000 characters). They need not be Git repositories. Directory attachment is required for future coding, but not for organizing sessions. Instructions and session records live in the app database, never in the attached directory. Adding or editing a project does not mutate that directory, create a worktree, invoke Git, launch a runtime, or authorize tools. Directory changes are rejected while a project has an active run.

### Workstation folder selection

Creation and settings show all fields immediately. The single **Browse** button opens the OS folder chooser: fixed `/usr/bin/zenity` on Linux, or `/usr/bin/osascript` with a static `choose folder` script on macOS. Browser and engine must run on the same workstation. Selection fills the field; cancellation preserves it. Manual absolute-path entry remains available. Native failures report actionable errors; there is no in-app folder browser or directory-listing API. Project save still validates that the directory exists and is accessible. macOS uses the chooser's default location rather than the typed path and has not been tested on a macOS host.

`POST /api/v1/directories/select` accepts only `{ path?: string }`: an optional absolute, NUL-free path of at most 4096 characters. It uses the existing Host/Origin/body guards, no shell, fixed chooser arguments, and only graphical-session environment essentials. No caller data enters the macOS script. There is one dialog engine-wide, a two-minute deadline and a 16 KiB combined output limit. Request disconnect/unmount, timeout and output overflow kill the chooser process group and wait for close before releasing the lock. Linux exit 1 means cancellation; macOS handles only AppleScript user cancellation (-128) as an empty successful result. Other failures are reported. Automated tests use fake processes/browser responses and disable graphical displays in the e2e engine; completed real-desktop selection/cancellation remains unqualified.

Live diagnosis on 2026-10-25: `GET http://127.0.0.1:3001/health` returned 200, but POSTing `{"path":42}` to the selection route returned 404 instead of the current code's 400. PID 46294 started at 19:49:35 +0800 from this checkout's `packages/engine`, running `tsx src/main.ts` without watch mode. All five graphical-session variables below were present, Zenity was executable, and its Wayland socket accepted a connection. A separate current-code real Zenity probe reached its 1.5-second timeout and reaped the chooser. The running engine needs an operator-approved restart to load the native route; no running service was restarted or environment changed during diagnosis. A healthy health endpoint alone does not prove that an updated route is loaded. The UI now explains this specific 404 and asks for an engine restart. See [commands, results and remaining desktop acceptance](docs/evidence/native-folder-selection.md).

The engine needs the logged-in user's graphical session. From a terminal **inside the GNOME session**, an operator can import session variables for subsequently started systemd user services (these are setup instructions, not commands run by the app):

```bash
systemctl --user import-environment DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS XAUTHORITY
dbus-update-activation-environment --systemd DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS XAUTHORITY
# Restart the installed engine user unit after import, using its actual unit name.
```

Import only variables present in that session. Wayland requires an accessible compositor socket (`WAYLAND_DISPLAY`, usually relative to `XDG_RUNTIME_DIR`); X11 requires `DISPLAY` and, when applicable, `XAUTHORITY`. Connection/authentication errors still surface as chooser failures. Import does not create a session before login; lingering alone does not provide a desktop. No dialog is opened during startup or capability checks, and no host environment is changed by the engine.

Projects (`/project`) lists all projects; the sidebar nests sessions under their project, without sidebar counts. Select a project for its overview, settings, and sessions; select a nested session for its history and project capabilities. The Projects **+** appears only while Projects is active. **New session** on the project overview creates a session owned by that project, with an optional title. **Approvals** shows exact requests at `/approvals`; `/inbox` remains a compatible alias. Actionable requests must be unexpired and bound to an active run's current incarnation; eligibility updates every second. Blocked requests remain visible with their reason. **More → Activity** opens history at `/activity`. **Chat** opens `/chat`; its contextual **+** creates a conversation at `/chat/:id`. Canonical project and session destinations use `/project/:projectId` and `/project/:projectId/sessions/:sessionId`. The legacy `/`, `/projects/:projectId`, and `/projects/:projectId/sessions/:sessionId` URLs remain compatible aliases without redirects; known-route navigation, including browser Back, retains the current connection and drafts. Leaving a chat cancels its active response. Reload or leaving for an unknown route tears down queries and streams; returning connects automatically. Late creation responses from an unmounted workspace cannot redirect a new workspace. Record an unavailable attempt under Diagnostics to inspect durable activity. There is no merge or push operation.

The local `POST /api/v1/projects` accepts `{ name, path?, instructions? }` (`path: null` means unattached). `POST /api/v1/projects/:id/settings` accepts `{ path?, instructions }`; omitting path retains the current attachment, and null explicitly detaches it. Both reject unknown fields. Settings activity records contain only the project ID, not instructions or directory content.

Migration `0004_project_containers` only adds nullable `directory` and non-null `instructions` columns and backfills directory from the original path. The old NOT NULL `path` column is retained as legacy data (new rows use an empty legacy value); the API reads the nullable directory column. No referenced table is rebuilt, no foreign keys are disabled, and existing IDs, relationships, triggers, indexes, run/approval records, and attached paths remain intact. Old migrations are unchanged.

Migration `0005_approval_consumption` adds only nullable `approvals.consumed_at`; existing approvals retain their decisions, identities, and expiry with null consumption. A scoped runner can claim an approved, current, unexpired request once. Consumption and one identity-only activity record commit atomically. All subsequent consume attempts return 409 while authenticated, even after response loss; consumed requests are blocked in the browser and observed as `unavailable/consumed`. This is an **at-most-once grant**, not proof of execution or exactly-once effects. The client makes one bounded POST without retry or a local execution journal. Future adapters must act only on the first successful response and must not automatically retry uncertain effects. No runtime callback is connected.

The internal `Store.consumeApproval(runnerToken, input)` derives scope and validates credential expiry/revocation inside the immediate transaction, after acquiring the write lock. A single captured timestamp checks both credential and approval expiry and supplies `consumedAt`. Tests reject expiry/revocation after HTTP auth with 401 and no claim/audit, and prove real SQLite lock contention with separate worker connections and an explicit lock barrier, followed by one grant and post-commit 409.

The workbench sidebar can collapse on desktop and opens through **Workspace navigation** on mobile (Escape closes navigation and returns focus). **Engine details** contains polling information and Refresh (Escape dismisses it). Connection loading and errors are announced; **Retry connection** or Refresh recovers when the engine becomes available. Sessions keep attempt history in the main canvas; **Session details** toggles stored directory, keyboard-scrollable full project instructions, project settings, runtime capability, and Diagnostics. The wide-screen inspector scrolls independently within the workbench; on narrow screens its content flows below the canvas. Collapsing these panels retains the current connection and settings drafts. Creation and settings dialogs retain unsaved fields when dismissed and reopened within the same connection; successful creation clears its form.

### Engine configuration

| Variable | Meaning |
| --- | --- |
| `AI_WORKSPACE_DB` | Optional SQLite filename. Its parent directory must already exist. |
| `XDG_DATA_HOME` | Default data root; otherwise `~/.local/share`. Default DB is `<data root>/ai-workspace/workspace.sqlite`. |
| `PORT` | Engine port, default `3001`. The dev proxy expects the default. |
| `AI_WORKSPACE_ORIGIN` | Exact permitted HTTP(S) loopback browser origin, default `http://127.0.0.1:<port>`. Not inferred from Host. |
| `NODE_ENV=production` | Disables the additional local Vite Origin allowlist. |
| `AI_WORKSPACE_CHAT_BASE_URL` | Optional OpenAI-compatible API base, e.g. `https://api.openai.com/v1`. HTTPS required except loopback HTTP; no userinfo, query, fragment, or redirects. |
| `AI_WORKSPACE_CHAT_API_KEY` | Provider API credential, supplied only to the engine environment. Never enter it in the browser or commit it. |
| `AI_WORKSPACE_CHAT_MODELS` | Comma-separated allowlist, e.g. `gpt-4.1-mini,gpt-4.1`. Only these IDs appear in the model picker. |
| `AI_WORKSPACE_CHAT_TOOLS` | Optional `on` (default) or `off`. `off` stops Chat offering read-only tools, for models that reject `tools`. Any other value fails startup. |
| `AI_WORKSPACE_CHAT_SEARCH_TOOL` | Optional LiteLLM `search_tool_name` (letters, digits, `_`, `.`, `-`). Adds a `web_search` tool that calls `POST <base>/search/<name>` with the Chat key. |
| `AI_WORKSPACE_SUPERVISOR_TOKEN` | Optional private 64-hex control credential shared only by engine and supervisor. Enables managed Codex text-task submission; never send it to a browser or runtime. |
| `AI_WORKSPACE_ENGINE_URL` | Supervisor's loopback engine origin; default `http://127.0.0.1:3001`. |
| `AI_WORKSPACE_RUNNER_DIRECTORY` | Required supervisor configuration: owner-only absolute runner-state root. See [managed setup](docs/managed-codex-setup.md). |

For local development, copy `.env.example` to `.env`; `pnpm dev` loads it into the engine, and shell variables take precedence. Set all three Chat variables on the engine and restart to enable new conversations and replies. All three unset leaves existing transcripts readable and shows setup guidance; partial or malformed configuration fails startup. Direct API usage uses the configured provider's billing route; there is no subscription-login fallback. No SDK or provider discovery call is used. Model selection is saved with each send and restored on reopening. The base URL receives `POST <base>/chat/completions` with `stream: true` and, unless `AI_WORKSPACE_CHAT_TOOLS=off`, a small set of read-only function tools: `get_current_time`, `read_project_memory` (project chats only; approved notes), `web_fetch` (public http/https pages only; private, loopback and link-local addresses are refused on every redirect hop) and, when configured, `web_search`. A turn allows at most 8 model calls and 8 tool calls per call, the last model call is sent without tools, and tool output is treated as untrusted data. There is no filesystem, shell or write tool. Tool calls show as collapsed rows in the reply and are saved with it; they are not replayed into later turns. The strict supported response format requires one choice, a `stop` or `tool_calls` finish reason and `[DONE]`; legacy `function_call` and other output fails visibly.

**Move chat** associates the same conversation and transcript with an existing project; it cannot move an active response and returns 503 without changing the conversation when Chat is unconfigured. The next send snapshots that project's current saved instructions. Neither association nor instructions enable filesystem reads, shell, agent delegation, or a Build session; a project only adds the read-only `read_project_memory` tool. Conversations are app-owned records in additive migration `0006_chat`; project sessions, coordination runs/approvals and runtime-native transcripts are separate. Browser backpressure cannot retain a response lock after cancellation/deadline: durable finalization precedes bounded best-effort terminal delivery. Provider completion requires clean EOF after `[DONE]`; subsequent data or truncated framing fails visibly. See [Chat protocol and limits](docs/chat-protocol.md).

New engine files are created under an owner-only umask; the default application directory is created with mode `0700`. Existing filesystem permissions are not repaired. Keep the database on local disk, outside untrusted projects. SQLite migrations run automatically at Store startup; startup failure does not advertise a healthy engine. Never run two engine services against one workspace database. `GET /health` and local `/api/v1/*` access need no token. API Host authorities must be exactly `127.0.0.1`, `localhost`, or `[::1]`, optionally with a valid port (1–65535), and match the request URL. Deceptive suffixes, userinfo and proxy-supplied Forwarded hosts are not trusted. Present Origins must exactly match the configured loopback allowlist (plus `http://127.0.0.1:5173` and `http://localhost:5173` in development); `null`, hostile Origins and `Sec-Fetch-Site: cross-site` are rejected. No permissive CORS is enabled. Native local clients such as curl may omit Origin. Authorization headers are not accepted on the public API. `/runner/v1/*` still requires its own scoped credential and rejects every Origin header; public routes cannot provision runner credentials or consume grants.

This is a **trusted-local-machine setup**: any local process can use the public API without a token. Host/Origin guards protect browser boundaries, not against hostile local processes. The engine cannot yet launch shell tools. Do not expose Vite or the engine to your LAN/Tailscale; remote HTTPS/auth and OS isolation remain future work. Runner-scoped transport and provider API-key authentication remain required for their respective roles.

## Writing

The Writing view keeps fandom notes and fics as plain Markdown files linked with `[[wikilinks]]`. On first use you pick a Library folder (any existing absolute path; it can be empty). The app writes only inside that folder, and only `.md` notes plus a hidden `.studio/` folder. `.studio/history/` holds a snapshot of each note before every save, rename-driven link rewrite or restore (last 50 per note). Files edited outside the app are picked up automatically, and a save is refused, not forced, when the file changed on disk. The design is in `docs/writing-studio.md`. Chapters get smart quotes, dashes and ellipses as you type (set `typography: straight` in the fic's `Fic.md` to turn them off), live preview of Markdown marks, word counts with a daily goal, a selection toolbar and a scene outline in the details pane.

New character notes use the Major template (appearance, personality, voice, motivation, wound and lie, conflicts, arc, relationships and more) or the short Minor one, chosen in the New dialog; guidance in the templates is in HTML comments, which are not indexed as links and are dropped on export.

Chapter notes have AI drafting. Scenes are the `## ` sections of a chapter; a scene can start with a card of `> gist:`, `> pov:`, `> place:`, `> characters:`, `> threads:` and `> beats:` lines. **Draft beats**, **Draft prose**, **Continue** (Ctrl+Enter, shown as dimmed text at the cursor; Tab accepts, Esc discards), **Improve** and **Rewrite…** work on the scene under the cursor. Every result is a proposal: nothing is written to the note until you accept it, and improve/rewrite results are reviewed one paragraph at a time. The engine builds the context itself (scene card, canon notes merged with the fic's notes as of the chapter, hard lore, the fic's `## Style`, the previous scene) and offers the model read-only `search_vault`, `read_note`, `backlinks` and `list_notes` limited to the fic and its fandoms' `Canon/` folders; "What the AI sees" lists what was sent. Backends are set per action group in **AI settings** (default: the Chat provider's first model) and can be overridden per run from Ctrl+K. Claude Code, Codex and OpenCode run as plain text generators: one turn in an empty temporary folder with no native tools, no file or shell access and every approval denied. Proposals are saved in `.studio/proposals/` (last 200) and accepting one is refused if the note changed since it was drafted.

Continuity tools build on the same notes. **Check canon** (scene at the cursor, or the whole chapter) compares the text with the merged canon and fic notes, hard lore, character State and the timeline, and lists contradictions in a Continuity section; divergences recorded in fic notes are treated as intentional. Each issue selects its quote in the editor, cites the notes, and offers **Rewrite with this fix**. **Update bible** reads a scene or chapter and proposes State lines, section text, new notes and aliases, each with a checkbox; **Apply selected** writes them, and a change aimed at a canon note goes to the fic's own copy (created like Diverge), never under `Canon/`. Timeline events can carry a numeric `order:` in their frontmatter; if `canon_point` in `Fic.md` is a `[[link]]` to such an event (a list of links, one per fandom, for a crossover), State lines and events after it are hidden from the AI, including from the vault tools. Free-text `canon_point` is only passed to the model. **Summarize** (per chapter in the details pane, or **Summarize stale chapters** in Ctrl+K) stores a short summary under `.studio/summaries/`; cached summaries of earlier chapters are included in the AI's context, and are labelled stale when the chapter changed after them. Nothing is summarized unless you ask. Canon check and Update bible use the Canon check and Extract backends from AI settings.

Views and export finish the set. **Outline** (toolbar, or Ctrl+K) lists a fic's chapters and scene cards with word counts and summary status, and a thread by chapter table built from the `> threads:` lines; clicking a scene opens the chapter at it. **Graph** draws the notes and their resolved links for a fandom, a fic or everything (capped at 1500 notes, the most linked kept), with type and orphan filters, pan and zoom; dashed lines join a fic note to the canon note it overrides. **Publish** in a chapter's or `Fic.md`'s details pane makes text for AO3 (HTML for the chapter text box, copied as rich text and source, plus the fields to copy one by one) or FFN (a `.html` document or `.txt` download, with the rating mapped to FFN's; E becomes M with a warning). Cards, comments, frontmatter and `[[?]]` markers are removed (markers are reported), `[[Target|label]]` becomes its label, and nothing is written to your notes. There is no `.docx` export, since FFN takes HTML and text. **Import from wiki…** (Ctrl+K) fetches one public http(s) page (private addresses are refused, and the page is treated as untrusted data) and drafts a canon note from it; you can edit the title and text, and **Create note** writes it as a new file under `<Fandom>/Canon/<Kind>/` with the page URL in `source:`, refusing to overwrite an existing note. This is the only place that writes under `Canon/`.

## Checks

```bash
pnpm check
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

`build` typechecks all packages and root test/config code, then builds the web assets. Engine development/start uses `tsx`; this is not yet a bundled production service release. The browser smoke test starts the real engine entrypoint and Vite on their default ports with a disposable database and automatic local connection. Both ports must be free. Its harness overrides all Chat provider variables with a local fake HTTP provider, regardless of inherited live credentials. It verifies creation, repeated unavailable attempts, chat streaming/Stop/navigation/reload/project association, offline Refresh recovery, late-response suppression after real navigation teardown, and narrow-screen overflow. Unit/integration tests additionally cover database reopen, populated migrations 1–5, chat active locks and explicit restart recovery, strict provider framing/timeouts, Host/Origin/cross-site guards, runner auth/body limits, SSE replay, approvals, event ordering, transactional rollback, outbox capacity/SQLite-full failures, role isolation, offline handoff, lost acknowledgements, and the finite delivery CLI. Live transport tests stop/reopen the HTTP server and Store; they do not prove vendor recovery, kill-during-fsync behavior, or process survival under systemd. Normal checks make no live model calls.

On Ubuntu 26.04 the pinned Playwright release does not recognize the OS. The Chromium smoke was run using `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64` for both installation and test execution; this is fallback-browser evidence, not official Ubuntu 26 qualification.

## Layout

```text
apps/web/          Project workspace
packages/engine/   Hono HTTP/SSE API; sole database writer
packages/db/       Drizzle schema, SQL migrations, coordination store
packages/shared/   Types, Zod schemas, protocol limits
packages/runner/   Bounded local outbox, scoped HTTP client, finite delivery CLI
packages/runtimes/ Pinned tools-disabled Codex stdio adapter
packages/supervisor/ Linux systemd dispatch and owned-unit reconciliation
tests/            Browser walkthrough and disposable real-engine harness
```

`packages/supervisor` now implements the Linux managed-unit boundary; `packages/runtimes` contains the pinned, tools-disabled Codex adapter. `packages/runner` also hosts that adapter in a separate OS unit. `apps/desktop` and `packages/mcp-tools` remain pending. Monaco, xterm, Electron and effectful runtime tools are not installed or enabled. The current interface uses native accessible controls and a local button component.

See [runner transport](packages/runner/README.md) and [the engine protocol](docs/runner-protocol.md) for APIs, limits, and delivery semantics. The CLI drains an already initialized outbox with a separately provisioned runner credential; it is not an agent launcher or a way to enable execution from the dashboard.

Skills: `packages/engine/src/skills.ts` scans the runtimes' skill folders passively (no runtime or script starts) and resolves picks; `packages/shared/src/skills.ts` holds the schemas; `apps/web/src/skills.tsx` is the `/skills` page and `apps/web/src/skill-picker.ts` the composer picker. Runtime checks sit in `packages/runtimes/src/live-claude.ts` and `live-codex.ts`.

See [Phase 1 progress](docs/phase-1.md) for remaining acceptance work. [PLAN.md](PLAN.md) records the partial implementation and Hono stack decision. The additional local `/srv/data/reference.md` brainstorm informs future chat/knowledge and optional role orchestration over external runtimes; the plan summarizes it without changing phase gates. Projects with nested sessions remains the primary navigation; Build is a conceptual capability. See the [Orca](docs/orca-ui-research.md) and [Odysseus](docs/odysseus-ui-research.md) research.
