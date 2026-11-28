# Rehearsal: AI Workspace stages

Gold: `hero-demo` (HomeStage structure, cursor and card), `ai-chat` (ChatStage: Stream, Thinking, drop-in question), `table-edit` / `form-error` (ApprovalsStage state change, read as patterns), `gmail` (MailStage, interaction only), `reorder` (AgentsStage drag, read as a pattern). I did not copy any gold folder verbatim and edit it: every scene was written in this folder from the app's own copy and tokens, following the gold's structure, beats and crops. No Google, Claude or OpenAI marks are drawn; runtimes are dots and words.

Beats and loops:
- HomeStage: card drops in, cursor to Approve, press, "Approved once", the log line lands, hold, reset (card closes, next request arrives). About 12 s. Poster: request approved and the log line written.
- ApprovalsStage: one exact request with file, previous and proposed SHA-256 readouts, expiry; cursor presses Approve; badge becomes Consumed; a new request swaps in (Swap) for the loop. About 10 s. Poster: consumed request.
- ChatStage: question typed and sent, Thinking, answer streams 42 ms per word, model chip (mono) appears when it finishes; composer says tools are disabled. Plays once. Poster: finished answer.
- MailStage: row opened, Reply pressed, draft appears (not sent), Discard, first message reopens. About 12 s. Poster: second message with draft.
- AgentsStage: Reviewer dragged from Library into Workers (held card follows the pointer), drop, count rolls 2 to 3, the worker is removed by its control, count rolls back. About 12 s. Poster: three workers.

Gate: `film.mjs --gate` ends `rehearsal passed` for all five at 760 and 390 wide (last run per scene in the final pass; see below). Gate lines still printed as motion notes, not failures:
- Collapse opening and closing rows (Mail, Agents): "appears with no entrance" / "vanishes with no exit" on one row each. The row fades within Collapse; the detector samples the first frame.
- Agents: "steps in its box" and "handoff shift" on the held card and the row it becomes (about 1px). Not fixed.
- Chat: "near-empty frames" around the loop start (about 2.5 s with only the composer on screen, while the next question is typed). Left as the loop's rest.
- Mail: a Swap crossfade reports "vanishes with no exit" on the outgoing pane text.

What changed from the gold: kit tokens mapped to the app's tokens (`look.css`); shadows are hairlines only; no plate, the stage is transparent; compact designs are redesigns (no user bubble on Home compact, list strip over pane on Mail, stacked library on Agents, no toolbar on Home compact).

Reviewed by eye (contact sheets or stills in `scratchpad/stage`): HomeStage wide loop sheet, AgentsStage wide loop sheet, HomeStage compact poster, ApprovalsStage wide poster, MailStage wide poster. Gate-only (no image viewed): Chat wide and compact, Approvals compact, Mail compact, Agents compact.

Not checked:
- Themes beyond default: no screenshot in `space` (dark only) or in `editorial`. Zen dark was not filmed either; the tokens are the app's, so it should follow, but it is unverified.
- Reduced motion: the kit shows the poster; I did not film `--reduced` in the loop, only as stills.
- Offscreen pausing and reentry: relies on the kit; not exercised.
- Real browser other than headless Chromium 1194; no touch or device check.
- Final pass of `review.md` (fresh-eye review) was not run as a separate reviewer.

Assumptions: the app's `data-theme`/`data-mode` attributes are set on `<html>` by the host page (the preview sets them itself). Model label "Claude · opus" follows the `opus` runtime alias in packages/shared; no model claim beyond that.
