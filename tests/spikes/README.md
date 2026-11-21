# Personal subscription smoke tests

Opt-in manual personal Claude Pro and ChatGPT subscription smoke tests. Both
retained scripts were run successfully on 2026-10-24; see the
[observed results](../../docs/evidence/personal-runtime-smoke.md).
These scripts are not product features, CI tests, or in-app adapters, and make no
recovery or production-support claims. Normal app checks never run model turns.

The Codex personal script now delegates to the product adapter rather than
maintaining a second configuration/parser. Its current sanitized summary differs
from the historical October 24 evidence. The managed qualification below is the
current in-app dispatch/restart test.

## Exact runtime pins

| Script | Runtime |
| --- | --- |
| `claude-personal.mjs` | Claude Agent SDK **0.3.309**, installed Claude Code CLI **2.1.309** |
| `codex-personal.mjs` | Installed Codex CLI/app-server **0.164.0** |

Use Node.js 22.12 or later. Have the exact CLIs on `PATH`, already signed in with
your personal first-party subscription. The scripts do not perform interactive
login. Version or authentication mismatches fail before a query/turn. API keys,
base-URL overrides, and Claude cloud-provider flags are removed from child
environments; there is no API-key/paid fallback.

## Isolated SDK installation

Install the pinned SDK outside the repository (no root dependency or lock changes):

```sh
SDK_INSTALL_DIR="$(mktemp -d /tmp/aiws-personal-sdk-XXXXXX)"
npm install --prefix "$SDK_INSTALL_DIR" --no-save --package-lock=false \
  --omit=optional --ignore-scripts @anthropic-ai/claude-agent-sdk@0.3.309
export AI_WORKSPACE_SMOKE_SDK_DIR="$SDK_INSTALL_DIR/node_modules/@anthropic-ai/claude-agent-sdk"
```

`AI_WORKSPACE_SMOKE_SDK_DIR` must point to the absolute **package directory** with
`package.json` and `sdk.mjs`. The script validates its name/version before dynamic
import and uses `which claude` to select the installed, separately pinned CLI.
Codex needs no SDK installation.

## Explicit opt-in execution

Each invocation below spends one tiny model turn from your **existing plan quota**:

```sh
node tests/spikes/claude-personal.mjs --run
node tests/spikes/codex-personal.mjs --run
```

Without exactly `--run`, each script prints usage and exits with code 2 before
environment setup, SDK loading, or runtime/login/model commands. Do not add these
invocations to automated test jobs.

Claude requests Sonnet with one turn, no tools, settings sources, MCP, plugins,
session persistence, or permission callbacks that allow execution. Safe/restricted
mode is enabled. Its 60-second abort deadline has a bounded shutdown fallback.
The marker and unchanged temporary working directory are asserted.

Codex first opens a configuration-only connection, reads configured MCP **names**,
validates they are safe for dotted overrides, and terminates that connection. A
new connection explicitly disables every discovered server; an empty root MCP
table would not disable inherited servers. Effective configuration is verified
before starting an ephemeral read-only thread. Shell tools/snapshots, hooks,
plugins, apps/browser, multi-agent, web search, project instructions, and shell
environment inheritance are disabled. Auth must be ChatGPT, configured provider
URLs must be HTTPS first-party endpoints, and the account-default model must
support low reasoning effort. Repository instruction sources and exposed MCP
tools must be empty before the turn. The expected bounded user-owned global
Codex AGENTS file may be loaded; `project_doc_max_bytes=0` does not disable it.
The stable 0.164.0 turn policy is
`{ type: 'readOnly', networkAccess: false }`.

Codex stdout lines, aggregate output, notification retention, connection lifetime,
and child shutdown are bounded. Unexpected tool/approval requests or tool items
fail closed. The product adapter verifies zero exposed MCP tools/resources
before starting the turn. Its summary reports the pin, auth route, mode and
unchanged scratch directory, without native thread/model identifiers.
Both scripts discard runtime stderr and report only fixed summary fields or a
safe failure stage, never raw responses, auth details, IDs, or tokens. Temporary
working directories are removed on normal success/failure; abrupt termination
may leave an empty directory in the OS temp area.

## Managed qualification

```sh
# Local dummy provider; no account credentials or external inference:
node --import tsx tests/spikes/codex-tool-catalog.mjs --run
# Disposable systemd runner and orphan-child cleanup; no model turn:
node --import tsx tests/spikes/systemd-lifecycle.mjs --run
# Disposable engine/supervisor/runner, one real personal Codex turn:
node tests/spikes/managed-codex.mjs --run
```

The last script requires explicit opt-in and spends plan quota. It asserts that
runner output is committed to its private outbox while the engine is stopped,
then recovers it after the engine and supervisor restart. It stops only its
test-owned units and removes its disposable database/files. It does not touch an
existing engine or install persistent services. See
[observed evidence](../../docs/evidence/managed-codex.md).

## Orchestration (M0 spikes and live smoke)

```sh
# Local dummy provider, no quota: which tools a live Codex thread exposes.
node tests/spikes/orchestration-codex-catalog.mjs --run
# Live custom tools, a held tool call (default 300 s), read-only and no native delegation:
node tests/spikes/orchestration-claude.mjs --run --hold 600
node tests/spikes/orchestration-codex.mjs --run --hold 600
# Claude coordinator delegates one task to a Codex worker in a throwaway repository:
node --import tsx tests/spikes/orchestration-smoke.mjs --run
# Eval suite (M10): two cases at k 2, one Claude and one Codex agent, in clean one-commit
# copies of a throwaway repository; checks isolation on the real runtimes (four worker turns):
node --import tsx tests/spikes/evals-smoke.mjs --run
```

All but the first spend plan quota and use the installed CLIs and SDK directly
from the workspace. See [observed evidence](../../docs/evidence/orchestration-spikes.md).

## Checks that spend no quota

```sh
node --check tests/spikes/claude-personal.mjs
node --check tests/spikes/codex-personal.mjs
node tests/spikes/claude-personal.mjs # expected: usage, exit 2
node tests/spikes/codex-personal.mjs # expected: usage, exit 2
pnpm exec biome check tests/spikes/claude-personal.mjs tests/spikes/codex-personal.mjs
```
