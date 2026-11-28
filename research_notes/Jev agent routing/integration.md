# Jev agent routing and integration

## Scope and research constraints

Research reflects sources reachable on October 27, 2026, fetched via WebFetch/WebSearch (no `gh` CLI was available, so GitHub data comes from rendered repo pages). Vendor claims are TypeSafe's own and have not been independently checked. Community repos are third-party and weeks old. This note complements the sibling notes in `research_notes/Jev capabilities and evidence/` (technical.md, adoption.md) and `research_notes/Jev capabilities/evidence.md`, and does not repeat their detail.

## What Jev and System One models are

### Takeaway
The product exists and is verifiable. Jev is TypeSafe AI's first "System One" model: unstructured state goes in, a typed, probabilistic decision over a schema defined in advance comes out. It does not generate text. It is in early access behind a waitlist.

### Cited Findings
- Jev is described as "a frontier-intelligence function call": unstructured state in, typed probabilistic decisions with calibrated probabilities and confidence out, no free-form text. It is trained with "Reinforcement Learning for Calibrated Decisions (RLCD)". [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)
- The interface is `POST /v1/systemone` with a `model` field (`jev-latest` is the default). There are three primitives: Choice, Score and Noul (yes/no probability). Jev accepts text only. [System One docs](https://docs.typesafe.ai/concepts/system-one)
- Choice supports up to 255 options, and the post describes a two-stage scoring approach for larger sets. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev); [Choice docs](https://docs.typesafe.ai/primitives/choice)
- Vendor cost and latency claims: input costs $0.042 per million tokens versus $0.20 to $10 for LLMs; output is "FREE (too cheap to meter)"; end-to-end latency is 70 to 500 ms versus 3 to 329 s for frontier models; speedups are 40x to 200x; the homepage claims 193.6x faster and 444.6x cheaper on workflow evals. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)
- The vendor's own caveats: latency was measured from West Coast laptops, pricing may be subsidized, eval references are an average of frontier models rather than ground truth, and "0% type errors" is a logical guarantee rather than a measurement. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)
- Suggested uses are "smart if-statements" (classify, route, score, branch), real-time applications, verification and guardrails, and map-reduce. The post frames coding agents as an LLM use case. It does not discuss routing subagents or files. [Launch post](https://typesafe.ai/blog/introducing-system-one-models-and-jev)

### Gaps
- No independent latency or accuracy measurement was found.

## Open-source versions and reimplementations

### Takeaway
No open-source reimplementation of the Jev model exists. The closest is TypeSafe's own `system-one-adapter-python`, which keeps the System One API and answers it with ordinary LLMs (OpenAI, Anthropic, Gemini). It suits A/B comparison or a fallback, and does not reproduce Jev's speed or cost. The official SDKs are open-source clients for the hosted API.

### Cited Findings
Figures are from the [typesafe-ai GitHub org](https://github.com/typesafe-ai) page, fetched 2026-10-27:

| Repo | What it is | License | Stars | Last update |
|---|---|---|---|---|
| [system-one-adapter-python](https://github.com/typesafe-ai/system-one-adapter-python) | Drop-in `TypeSafeClient` replacement backed by LLM APIs | MIT | 404 | Sep 22, 2026 |
| [typesafe-sdk-js](https://github.com/typesafe-ai/typesafe-sdk-js) | Official TS/JS client | MIT | 285 | Oct 15, 2026 |
| [typesafe-sdk-python](https://github.com/typesafe-ai/typesafe-sdk-python) | Official Python client | MIT | 303 | Oct 15, 2026 |
| [skills](https://github.com/typesafe-ai/skills) | Agent skill for designing TypeSafe integrations | MIT | 2,836 | Oct 23, 2026 |
| [WorkflowEvals](https://github.com/typesafe-ai/WorkflowEvals) | Published eval workflow code | Apache-2.0 | 21 | Sep 29, 2026 |

- The adapter has 6 commits, no releases and 8 open issues, and depends on `typesafe-sdk>=0.7.0`. It needs extra config (`structured_outputs`, `llm_answer_mode`, `normalize_probabilities`) plus `provider` and `model` on every call, and it returns `usage` (tokens, retries, latency) and `debug`. Its README says it is "Useful for comparing TypeSafe against an LLM on cost/speed/intelligence." [Adapter README](https://github.com/typesafe-ai/system-one-adapter-python)
- The official skill's only routing example is application-level ("route incoming support tickets by department, with human review for uncertain decisions"), not agent-internal routing. [Skills README](https://github.com/typesafe-ai/skills)

### Gaps
- The adapter is Python only. No TypeScript adapter was found, which matters because this repo is TypeScript.

## How people use it inside agent loops

### Takeaway
TypeSafe has not published an agent-loop routing workflow. Community projects, all third-party and a few weeks old, share one loop shape: before the main model call, send redacted turn text plus a catalogue of names and descriptions as a Choice, threshold the confidence in code, and fail open to the default behaviour. None of them uses Jev to choose files to edit. The nearest thing is ranking passages or search results to read.

### Cited Findings
- A GitHub search turns up roughly 37 related repos, among them `kerpopule/hermes-jev-skills` (1.2k stars), `GodsBoy/jev-agent-skill-router` (31), `qualixar/jev-decision-layer` ("typed task, tool, skill, and review routing") and `JoacoMarc/jev-harness-router` ("one 350ms Jev call picks model tier, effort, tools, and skill"). [GitHub search](https://github.com/search?q=jev-agent-skill-router&type=repositories)
- Loop in `jev-agent-skill-router`:
  1. Sort candidates and split them into batches.
  2. Run a parallel Choice per batch and keep the top 2 of each.
  3. Repeat until one final Choice fits, with explicit `no_skill` and `review` options.
  4. Run separate need, ambiguity and fit judgements, then apply thresholds in Python.
  5. Return `route`, `no_skill` or `review`, where `review` means abstain.

  There are no automatic retries, and a malformed response becomes `review`/`invalid_response`. MIT, 4 commits. [Repo](https://github.com/GodsBoy/jev-agent-skill-router)
- Loop in `hermes-jev-skills`:
  - Model routing: each turn, redacted and capped at 2,500 chars, goes to Jev before the agent acts, with a 2.5 s budget, a shadow mode, and a fail-open fallback to the current model. About 0.4 s per turn.
  - Skill selection: the turn plus skill names and descriptions; 377 skills in about 2.8 s.
  - Memory: Jev picks which retrieved passages are worth reading, with paths replaced by `P0`, `P1` and so on.
  - Search: Jev ranks results and picks the next query from candidates the caller supplies.

  Every feature fails open. MIT, 193 commits. [Repo](https://github.com/kerpopule/hermes-jev-skills)

### Inferences
- The common pattern: the caller owns the candidate set, Jev only picks from it, code applies the thresholds, and a low-confidence answer leaves default behaviour in place. That fits a coordinator choosing among team workers.

### Gaps
- No public example uses Jev to pick files to edit or to set worktree path scopes. The file-related use found is ranking passages to read. A video titled "10 levels of Jev in an agent harness: ... cheap file reads" (openclawdatabase.com) was surfaced by search but is a secondary source and was not checked.

## Integration feasibility for this repo

### Takeaway
There is a clean plug-in point. Worker selection already resolves to a `config` inside `delegate()`, so a Jev Choice can fill in `agent` when the coordinator leaves it out, before the default-worker fallback. File selection is weaker: `paths` is free text written by the coordinator, and nothing in the repo enumerates candidate files, so Jev would need a candidate list built from git first. Recommendation: do not add it now. If you try it, do worker selection only, behind a flag, in shadow mode, with fail-open.

### Cited Findings (this repo)
- Today the LLM coordinator selects workers: it is told to "pick each one by its description" (`packages/engine/src/orchestrator.ts:47-48`), `task_agents` lists the team (`packages/shared/src/tools.ts:15`, implemented at `packages/engine/src/orchestrator.ts:357-381`), and `task_delegate.agent` is optional with "omit for the default" (`packages/shared/src/tools.ts:43-47`).
- Resolution point: `delegate()` matches `input.agent` against `allowedConfigs(snapshot)` and otherwise uses `snapshot.defaultWorkerConfigId`, raising a 400 if nothing matches (`packages/engine/src/orchestrator.ts:798-822`).
- The candidate descriptions Jev would need already exist: `AgentConfig.description`, "coordinators pick workers by it" (`packages/shared/src/agent.ts:39-40`).
- File scope: `paths` is optional coordinator text (`packages/shared/src/tools.ts:38-42`), stored on the task (`packages/engine/src/orchestrator.ts:834`, `packages/shared/src/agent.ts:221-222`). The only file enumeration is post-hoc `changedFiles` (`packages/engine/src/worktrees.ts:170`), which feeds overlap detection (`packages/engine/src/orchestrator.ts:88-105`).
- There is no HTTP model client among engine dependencies (`packages/engine/package.json:13-21`), so this would add `@typesafe-ai/sdk` or a hand-written `fetch`.

### Minimal sketch (worker selection only)
```ts
// packages/engine/src/router.ts (new)
export interface WorkerRouter {
  pick(input: { title: string; spec: string; candidates: { id: string; description: string }[] }):
    Promise<{ id: string; confidence: number } | null>; // null = no opinion
}
// Jev impl: POST https://api.typesafe.ai/v1/systemone, one Choice over candidate ids (cap 255),
// state = {title, spec}; AbortSignal.timeout(500); any error -> null.

// orchestrator.ts delegate(), in place of the default branch at :812-817
const routed = !wanted && router
  ? await router.pick({ title: input.title, spec: input.spec, candidates: allowed })
  : null;
const config = wanted ? /* existing match */
  : (routed && routed.confidence >= 0.8 && allowed.find((c) => c.id === routed.id))
    || allowed.find((item) => item.id === snapshot.defaultWorkerConfigId);
// record routed.id/confidence on the task (shadow mode: log only) for later review
```
Add `router?: WorkerRouter` to `OrchestratorOptions` (`packages/engine/src/orchestrator.ts:25`), so it is off unless configured.

### Risks
- Misrouting: a confident wrong pick sends a spec to an unsuited worker. Mitigations: only route when `agent` is omitted, use a confidence threshold, keep the default fallback, and log the pick on the task.
- Small benefit: teams are usually a few workers, and the coordinator LLM has already read the descriptions and picks them reliably. Jev saves a pick that already costs almost nothing.
- Latency: the vendor claims 70 to 500 ms. That is small next to worktree creation and a worker turn, but it is added inside `delegate()`. Keep a timeout.
- Dependency and data: an external early-access, possibly subsidized API (see the launch-post caveats). Spec text, which may include code, leaves the machine. It needs a key and a waitlist slot.
- File selection: Jev cannot read the repo. It would need a candidate list (for example `git ls-files` filtered by keywords) and a Choice capped at 255, so it adds a retrieval step the coordinator already handles by reading files.

### Recommendation
Do not integrate now. The coordinator already makes both decisions with full context, and the plug-in point is small enough to add later. If you want data, implement the `WorkerRouter` sketch in shadow mode (log only), or use `system-one-adapter-python` offline to compare picks against coordinator choices before taking a runtime dependency.
