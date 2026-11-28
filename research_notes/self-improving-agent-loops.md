# Self-improving agents: graphs, loops, and what fits this workspace

Researched 2026-11-21. Metadata for entries marked ✓ was checked against OpenAlex/arXiv.
Entries marked ~ came from search results only; read them before citing.

## The landscape in one paragraph

Self-improvement work splits by **what gets changed**:
1. the **context** the model sees (reflections, playbooks, memories, skills),
2. the **workflow graph** (which agents or steps run, in what order),
3. the **agent's own code or harness**.

Nearly every method runs the same loop: *run → score/critique the trace → propose a change → keep it only if it scores better on held-out tasks → archive*. The approaches differ in the search strategy (linear, MCTS, evolutionary archive) and in where the score comes from (benchmark, tests, self-preference).

## Papers

### 1. Context and memory (cheapest; no weights, no code changes)

| Paper | Idea | Notes |
|---|---|---|
| ✓ **Reflexion**, Shinn et al. 2023 (arXiv 2303.11366) | After a failure, the agent writes a verbal lesson and the next attempt gets it in context. | The baseline loop. |
| ✓ **Voyager**, Wang et al. 2023 (arXiv 2305.16291) | Successful behaviour is saved as reusable code skills in a growing library, plus an automatic curriculum. | The origin of "skill library". |
| ✓ **Agent Workflow Memory**, Wang, Mao, Fried, Neubig 2024 (arXiv 2409.07429) | Reusable workflows are induced from successful trajectories and added to memory. Works offline or online. | Close to "turn good sessions into skills". |
| ✓ **GEPA**, Agrawal et al., ICLR 2026 (arXiv 2507.19457) | Reflective prompt evolution: an LLM reads execution traces, proposes prompt edits and keeps a Pareto front of candidates. | Part of DSPy. Reported to beat RL (GRPO) using far fewer rollouts. |
| ✓ **ACE: Agentic Context Engineering**, ICLR 2026 (arXiv 2510.04618) | Context is kept as an evolving **playbook**. Generator, Reflector and Curator roles make *incremental delta edits* instead of rewrites, which avoids "context collapse". | Reports +10.6% on agents (AppWorld). Code: github.com/ace-agent/ace. **Most directly applicable.** |
| ✓ **Meta Context Engineering via Agentic Skill Evolution**, Ye et al. 2026 (arXiv 2601.21557) | Bi-level: evolves the context-engineering *skills* and the context artifacts together. | |
| ✓ **CoEvoSkills**, Zhang et al. 2026 (arXiv 2604.01687) | Skills and their verifiers co-evolve, so a skill is accepted only when it passes generated checks. | Addresses "who validates a new skill". |
| ~ MemSkill (2602.02474), MUSE-Autoskill (2605.27366), Skill-V (2610.11781), HyperSkill (2608.16114), SelfEvoSkill (2606.14239) | Variants of learned, refined and verified skill libraries. | Not read. |

### 2. Workflow and graph optimization

| Paper | Idea | Notes |
|---|---|---|
| ✓ **GPTSwarm: Language Agents as Optimizable Graphs**, Zhuge et al. 2024 (arXiv 2402.16823) | Agents are computational graphs. Node prompts are optimized, and edges (who talks to whom) are optimized with RL. | The canonical "graph" paper. |
| ✓ **ADAS: Automated Design of Agentic Systems**, Hu, Lu, Clune, ICLR 2025 (arXiv 2408.08435) | A meta-agent writes new agent designs *as code* and keeps an archive of evaluated designs. | |
| ✓ **AFlow**, ICLR 2025 oral (arXiv 2410.10762) | Workflows are code graphs of LLM nodes, searched with MCTS using execution feedback. Reported +5.7% over hand-designed workflows, and lets cheap models match GPT-4o. | Argues that code handles conditionals better than a pure graph. |
| ~ AgentFactory (arXiv 2609.01045) | Optimizes the model and the workflow together. | Not read. |

### 3. Self-modifying agents and harnesses

| Paper | Idea | Notes |
|---|---|---|
| ✓ **Darwin Gödel Machine**, ICLR 2026 (arXiv 2505.22954) | Keeps an archive of coding agents. Each agent edits its own codebase and the change is validated on SWE-bench and Polyglot. Reported 20→50% on SWE-bench. | Open-ended archive beats greedy hill-climbing. Sandboxed, with human oversight. |
| ✓ **Evolving Agents in the Dark: Retrospective Harness Optimization via Self-Preference**, Pan et al., EMNLP Findings 2026 (arXiv 2606.05922) | Optimizes the harness from *past trajectories only*, with no external reward and self-preference as the signal. | Relevant because this workspace has transcripts but no benchmark. |
| ~ Beyond Skill Evolution: Self-Evolving Context Management Policies (arXiv 2609.34649) | Evolves the context-management policy of long-horizon harnesses, with a paired held-out gate. | Only the reference list was seen. |

### Surveys
- ✓ *A Survey of Self-Evolving Agents: What, When, How, and Where to Evolve* (arXiv 2507.21046, v4 Jan 2026), with a paper list at github.com/CharlesQ9/Self-Evolving-Agents.
- ✓ *A Comprehensive Survey of Self-Evolving AI Agents* (Fang et al., arXiv 2508.07407).
- ✓ *Automated Design of Agentic Systems: A Survey…* (Madžar & Mekterović, Preprints.org 2026, doi 10.20944/preprints202606.0238.v1).

## Practitioner patterns: Anthropic, Warp and Hermes

These were read from the full pages on 2026-11-21. The Hermes entry covers only the docs landing page.

- **Dreaming** (Anthropic, *The components of agent memory*, Nov 6 2026). An offline pass reads finished session transcripts and rewrites memory: it fixes wrong notes, adds new ones, builds linked wikis, and decides what gets preloaded. Notes are **checked against the original transcripts**. In the Pokémon case, the stale note "Mt Moon DONE" kept the agent stuck until dreaming corrected it.
  - Reported numbers: CL-Bench with Opus 5.5 went from 0.655 stateless to 0.838 with memory. A wiki built over 128 dreaming sessions went from 13% to 48% on 25 questions; wiki plus search reached 61%, against 53% for search alone.
  - Pitfalls: "record only failures" rules *hurt* (−0.234). Wrong notes get carried into every session. Bloat is a risk: one wiki grew to 1.77× the corpus. Fewer, sharper files did better (9 files and 4 badges against 413 files and 1 badge). Parallel agents writing to one shared file lost facts (41 of 57 kept); one page per agent kept all 57.
  - Also available as a Managed Agents research preview, where changes can apply automatically or be reviewed first. Cookbook: "Dreaming with a dynamic workflow".
- **Generator / evaluator separation** (Anthropic, *Harness design for long-running apps*, Mar 24 2026). The planner writes the spec. Before each sprint, the generator and evaluator agree a **sprint contract** of testable done-criteria. The evaluator then exercises the live app (Playwright) and fails the sprint if any criterion falls below its hard threshold. The key pitfall: "Out of the box, Claude is a poor QA agent", because it talks itself into approving the work. QA prompts were tuned from logs over several rounds. Keep the evaluator only while the task is beyond what the model does reliably on its own; they removed sprints once Opus 4.6 arrived.
- **Outcomes** (Managed Agents, May 19 2026). You write a rubric, a separate grader scores the output in its own context, and the agent retries. Reported up to +10 points of task success over a plain prompting loop.
- **Improver-skill loop** (Warp on the Claude blog, Aug 26 2026). This is the cleanest fit for this workspace:
  - A base skill does the work, such as PR review or issue triage.
  - Human reactions are captured where people already work, in PR and issue comments.
  - A scheduled **improver skill** compares what the agent suggested with how humans responded, and opens a **small PR editing the base skill**. A human reviews and merges it.
  - Advice: "write principles, not rules", explain the why, and filter whose feedback counts. Skills are stable and procedural; memory is auto-written by the agent and changes constantly.
- **Evals** (Anthropic, *Demystifying evals for AI agents*, Jan 9 2026). Start with "20–50 simple tasks drawn from real failures". Split capability evals (low pass rate) from regression evals (near 100%), and graduate saturated capability tasks into the regression suite. Track pass@k against pass^k. Start every trial from a clean environment: Claude once read git history left over from earlier trials. "Read the transcripts!"
- **Hermes Agent** (Nous Research, MIT license). The docs list agent-curated memory with **periodic nudges**, autonomous creation of skills (agentskills.io-compatible `SKILL.md`), skill self-refinement during use, FTS5 cross-session recall with LLM summaries, and Honcho user modelling. A secondary guide says the agent reviews the conversation every ~10 turns to decide whether to save a memory or write a skill (not confirmed in the primary docs). Risk noted by third parties: self-evaluation is unreliable, and the loop can modify skills that users wrote. Unlike Warp's design, it applies changes without a review gate.

## What fits this workspace

Relevant constraints from the current design (`docs/agents-orchestration.md`, `README.md`):
- the coordinator→worker graph has a fixed depth of 1;
- workers report once, with a summary plus a diff;
- transcripts are durable (`agent_sessions` / `agent_items`);
- the skills inventory is **read-only**, and nothing installs or edits skills;
- approvals and merges are human-only.

Self-improvement here therefore has to **propose** changes for a human to approve, never apply them silently. That matches DGM's "human oversight" setup and the approval model already in place.

Candidate increments, cheapest first:

0. **Revised top pick after the practitioner pass: a nightly "dream" plus an improver skill (Anthropic dreaming, Warp).**
   - A scheduled job reads the day's finished sessions from `agent_items`, together with your human signals: merged or discarded diffs, approval denials, and your corrections in chat.
   - Output A: corrected per-project memory notes, checked against the transcripts. Keep them small, with one page per topic.
   - Output B: small proposed diffs to project skills or instructions, each with its evidence. They appear in Approvals, and nothing applies without your approval.
   - This takes Hermes's loop and adds Warp's review gate. It also keeps the read-only skill model intact. Items 1–2 below are the lighter-weight version of the same idea.
1. **Reflection on completion (Reflexion/ACE).** When a worker reports, or a session ends, a cheap model reads the transcript and the diff and writes 1–3 *delta* lessons tagged by project ("tests live in X", "biome fails on Y"). Store them in the app DB as project playbook entries and inject them into project instructions on the next session. Use ACE's itemized append and merge, never a rewrite, so lessons don't erode.
2. **Skill proposals from good sessions (AWM/Voyager).** When a human merges a worker's diff, that is a free success label. Induce a candidate `SKILL.md` from the trajectory and surface it as a **proposal** in Approvals. Accepting it is the only write path, which keeps the current fail-closed skill model intact.
3. **Outcome log as the scoring signal.** Every loop above needs a score. Record per task: merged or discarded, number of approval denials, tests passing, turns, and cost. Without a benchmark, this log is what makes Retrospective Harness Optimization-style self-preference or A/B comparisons possible.
4. **Prompt and coordinator tuning offline (GEPA).** Once the outcome log has a few dozen tasks, run GEPA over the coordinator's decomposition prompt and the worker system prompts, replaying past tasks in worktrees. Gate any change on a held-out split (the paired gate from 2609.34649 and DGM).
5. **Graph search over teams (AFlow/GPTSwarm), last.** The "project teams" from M5 are already a small graph: which runtime takes which role, and whether a reviewer node runs. AFlow-style search over those templates only pays off once items 3 and 4 exist. Keep code-based workflow definitions rather than a pure graph DSL, as AFlow argues.

Skip for now: DGM-style self-modification of the workspace's own code. It needs a sandboxed benchmark harness, and its value at this scale is unclear.

## Sources
- https://arxiv.org/abs/2303.11366 · https://arxiv.org/abs/2305.16291 · https://arxiv.org/abs/2409.07429
- https://arxiv.org/abs/2507.19457 · https://arxiv.org/abs/2510.04618 · https://arxiv.org/abs/2601.21557 · https://arxiv.org/abs/2604.01687
- https://arxiv.org/abs/2402.16823 · https://arxiv.org/abs/2408.08435 · https://arxiv.org/abs/2410.10762
- https://arxiv.org/abs/2505.22954 · https://doi.org/10.18653/2026.findings-emnlp.2439
- https://arxiv.org/abs/2507.21046 · https://arxiv.org/abs/2508.07407
- https://www.anthropic.com/research/components-of-agent-memory · https://www.anthropic.com/research/harness-design-long-running-apps
- https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents · https://claude.com/blog/new-in-claude-managed-agents
- https://claude.com/blog/how-warp-builds-self-improving-agents-on-claude · https://platform.claude.com/cookbook/managed-agents-cma-dreaming-with-a-dynamic-workflow
- https://hermes-agent.nousresearch.com/docs
