import { randomUUID } from 'node:crypto';
import type { Store } from '@ai-workspace/db';
import type { LiveAgent } from '@ai-workspace/runtimes';
import {
  CHAT_LIMITS,
  WorkspaceError,
  WRITING_LIMITS,
  type WritingAcceptOpsResult,
  type WritingAction,
  type WritingBackend,
  type WritingChapterSummary,
  type WritingConfig,
  type WritingEvent,
  type WritingGroup,
  type WritingImportInput,
  type WritingProposal,
  type WritingSettings,
  type WritingSummary,
  writingAcceptInput,
  writingDiscardInput,
  writingImportInput,
  writingRunInput,
  writingSettingsSchema,
  writingStopInput,
} from '@ai-workspace/shared';
import type { ChatProvider } from './chat.js';
import { type ChatToolDeps, ToolError, webFetch } from './chat-tools.js';
import { type LibraryEngine, segmentName } from './library.js';
import { createGenerator, type WritingTool } from './writing-ai.js';
import {
  assemble,
  beatsBlock,
  chapterTitle,
  ficScope,
  insertParts,
  lineFeeds,
  readSummary,
} from './writing-context.js';
import { applyExtractOps, parseCheck, parseExtract } from './writing-continuity.js';
import {
  fetchProblem,
  IMPORT_SYSTEM,
  importPrompt,
  parseImport,
  wikiApiUrl,
  wikitextFromApi,
  wikitextToText,
} from './writing-import.js';
import { vaultTools } from './writing-tools.js';

export interface WritingAiOptions {
  store: Store;
  library: LibraryEngine;
  chatProvider?: ChatProvider | undefined;
  /** Which live runtimes are installed; the agent host's cached probe. */
  runtimes: () => Promise<{ runtime: string; available: boolean; detail: string }[]>;
  createAgent?: (runtime: 'claude' | 'codex' | 'opencode') => LiveAgent;
  /** Network hooks for wiki import; tests pass fakes so nothing leaves the machine. */
  fetchDeps?: ChatToolDeps;
}

const GROUP: Record<WritingAction, WritingGroup> = {
  draft: 'draft',
  continue: 'draft',
  improve: 'improve',
  rewrite: 'improve',
  check: 'check',
  extract: 'extract',
  summarize: 'extract',
  import: 'extract',
};
/** Actions whose result is text applied to the note; the others have their own way of ending. */
const TEXT_ACTIONS: WritingAction[] = ['draft', 'continue', 'improve', 'rewrite'];
/** A runtime model ID or alias: never starts with a dash, so it cannot pass as a command-line flag. */
const RUNTIME_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/;
const busy = () => new WorkspaceError(409, 'A draft is already running for this note', 'busy');
const conflict = () =>
  new WorkspaceError(409, 'The note changed since this was drafted. Run it again.', 'conflict');

export function createWritingAi(options: WritingAiOptions) {
  const { store, library, chatProvider } = options;
  const generator = createGenerator({
    chatProvider,
    ...(options.createAgent ? { createAgent: options.createAgent } : {}),
  });
  /** One generation per note at a time. */
  const active = new Map<string, { proposalId: string; controller: AbortController }>();

  const defaults = (): WritingSettings => {
    const choice = { backend: 'chat' as const, model: chatProvider?.models[0] ?? null };
    return { actions: { draft: choice, improve: choice, check: choice, extract: choice } };
  };
  const settings = (): WritingSettings => store.writingSettings() ?? defaults();

  const save = (proposal: WritingProposal) =>
    library.proposals.write(proposal.id, JSON.stringify(proposal), WRITING_LIMITS.proposalsKept);
  function load(id: string): WritingProposal {
    let raw: string | null;
    try {
      raw = library.proposals.read(id);
    } catch (error) {
      if (error instanceof WorkspaceError && error.status === 400)
        throw new WorkspaceError(404, 'Proposal not found');
      throw error;
    }
    if (!raw) throw new WorkspaceError(404, 'Proposal not found');
    const proposal = JSON.parse(raw) as WritingProposal;
    // A proposal left streaming by a stopped engine is over.
    if (proposal.status === 'streaming' && active.get(proposal.path)?.proposalId !== proposal.id)
      proposal.status = 'interrupted';
    return proposal;
  }

  async function availability(backend: WritingBackend, model: string | null) {
    if (backend === 'chat') {
      if (!chatProvider || chatProvider.models.length === 0)
        throw new WorkspaceError(503, 'No Chat provider is configured', 'backend_unavailable');
      const chosen = model ?? chatProvider.models[0] ?? null;
      if (!chosen || !chatProvider.models.includes(chosen))
        throw new WorkspaceError(503, 'That Chat model is not available', 'backend_unavailable');
      return chosen;
    }
    if (model !== null && !RUNTIME_MODEL.test(model))
      throw new WorkspaceError(400, 'That model name is not valid', 'invalid_request');
    const status = (await options.runtimes().catch(() => [])).find(
      (item) => item.runtime === backend,
    );
    if (!status?.available)
      throw new WorkspaceError(
        503,
        `${backend} is unavailable${status ? `: ${status.detail}` : ''}`,
        'backend_unavailable',
      );
    return model;
  }

  /** Runs the model for a proposal, streaming its events in order whatever the model's pace. */
  async function generate(
    proposal: WritingProposal,
    job: {
      backend: WritingBackend;
      model: string | null;
      system: string;
      prompt: string;
      tools: WritingTool[];
      signal: AbortSignal;
      controller: AbortController;
      emit: (event: WritingEvent) => Promise<void>;
    },
  ) {
    let bytes = 0;
    let overLimit = false;
    const queue: WritingEvent[] = [];
    let sending: Promise<void> = Promise.resolve();
    const flush = () => {
      sending = sending.then(async () => {
        for (let event = queue.shift(); event; event = queue.shift())
          await job.emit(event).catch(() => {});
      });
      return sending;
    };
    const result = await generator.generate({
      backend: job.backend,
      model: job.model,
      system: job.system,
      prompt: job.prompt,
      tools: job.tools,
      signal: job.signal,
      onText: (text) => {
        if (overLimit) return;
        bytes += Buffer.byteLength(text);
        if (bytes > CHAT_LIMITS.assistantBytes) {
          overLimit = true;
          job.controller.abort();
          return;
        }
        proposal.output += text;
        queue.push({ event: 'proposal.delta', proposalId: proposal.id, text });
        void flush();
      },
      onReset: () => {
        bytes = 0;
        overLimit = false;
        proposal.output = '';
        queue.push({ event: 'proposal.reset', proposalId: proposal.id });
        void flush();
      },
      onTool: (call) => {
        proposal.tools.push({
          ...call,
          result: call.result.slice(0, WRITING_LIMITS.toolResultStored),
        });
        queue.push({ event: 'proposal.tool', proposalId: proposal.id, call });
        void flush();
      },
    });
    await flush();
    return { result, overLimit };
  }

  /** Wiki import: fetch the page, have the model draft a new canon note, and keep it as a proposal. */
  async function beginImport(request: WritingImportInput) {
    const fandom = segmentName(request.fandom, 'fandom');
    if (fandom === 'Crossovers')
      throw new WorkspaceError(400, 'Choose a fandom, not Crossovers', 'invalid_request');
    // One import per folder at a time; it is the proposal's path until the note is named.
    const key = `${fandom}/Canon/${request.type}`;
    if (active.has(key)) throw busy();
    const choice = request.backend ?? settings().actions.extract;
    const model = await availability(choice.backend, choice.model);
    if (active.has(key)) throw busy();
    const proposal: WritingProposal = {
      id: randomUUID(),
      action: 'import',
      mode: null,
      path: key,
      baseVersion: '',
      range: { from: 0, to: 0 },
      original: '',
      lead: '',
      trail: '',
      report: null,
      output: '',
      backend: choice.backend,
      model,
      status: 'streaming',
      error: null,
      context: [{ label: 'Wiki page', chars: 0, sources: [request.url] }],
      tools: [],
      createdAt: new Date().toISOString(),
    };
    save(proposal);
    const controller = new AbortController();
    active.set(key, { proposalId: proposal.id, controller });
    return {
      proposal,
      abort: () => controller.abort(),
      async run(emit: (event: WritingEvent) => Promise<void>) {
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(WRITING_LIMITS.totalMs),
        ]);
        try {
          await emit({ event: 'proposal.started', proposal: { ...proposal } });
          let page = '';
          const deps = options.fetchDeps ?? {};
          // A MediaWiki page is read through its API: the HTML is often blocked for bots.
          const api = wikiApiUrl(request.url);
          if (api)
            try {
              const wikitext = wikitextFromApi(await webFetch(api, deps, signal));
              if (wikitext) page = wikitextToText(wikitext);
            } catch (error) {
              if (signal.aborted) throw error;
            }
          if (!page.trim())
            try {
              page = await webFetch(request.url, deps, signal);
            } catch (error) {
              if (signal.aborted) throw error;
              throw new Error(
                error instanceof ToolError
                  ? fetchProblem(error.message, api !== null)
                  : 'Fetch failed',
              );
            }
          if (!page.trim()) throw new Error('The page has no readable text');
          const section = proposal.context[0];
          if (section) section.chars = page.length;
          const { result, overLimit } = await generate(proposal, {
            backend: choice.backend,
            model,
            system: IMPORT_SYSTEM,
            prompt: importPrompt(request, page),
            tools: [],
            signal,
            controller,
            emit,
          });
          proposal.output = result.text || proposal.output.trim();
          proposal.status = overLimit
            ? 'failed'
            : result.status === 'completed'
              ? 'ready'
              : result.status;
          proposal.error = overLimit
            ? 'The draft is longer than the limit'
            : (result.error ?? null);
          if (proposal.status === 'ready' && !proposal.output.trim()) proposal.status = 'refused';
          if (proposal.status === 'ready') {
            const note = parseImport(proposal.output, { ...request, fandom });
            if (note) {
              proposal.report = { note };
              proposal.path = note.path;
            } else {
              proposal.status = 'failed';
              proposal.error = 'bad_output';
            }
          }
        } catch (error) {
          proposal.status = 'failed';
          proposal.error = error instanceof Error ? error.message : 'Import failed';
        } finally {
          active.delete(key);
          try {
            save(proposal);
          } catch {
            // The result still reaches the open page.
          }
        }
        await emit({
          event: proposal.status === 'ready' ? 'proposal.completed' : 'proposal.failed',
          proposal: { ...proposal },
        }).catch(() => {});
      },
    };
  }

  return {
    settings,
    async config(): Promise<WritingConfig> {
      const probed = await options.runtimes().catch(() => []);
      const backends = (['chat', 'claude', 'codex', 'opencode'] as const).map((backend) => {
        if (backend === 'chat') {
          const models = chatProvider?.models ?? [];
          return {
            backend,
            available: models.length > 0,
            detail: models.length > 0 ? '' : 'No Chat provider is configured',
            models: [...models],
          };
        }
        const status = probed.find((item) => item.runtime === backend);
        return {
          backend,
          available: status?.available === true,
          detail: status?.detail ?? 'Not installed',
          models: [],
        };
      });
      return { settings: settings(), backends };
    },
    setSettings(input: unknown): WritingSettings {
      const value = writingSettingsSchema.parse(input);
      for (const choice of Object.values(value.actions))
        if (
          choice.backend === 'chat' &&
          choice.model &&
          !chatProvider?.models.includes(choice.model)
        )
          throw new WorkspaceError(400, 'That Chat model is not available', 'invalid_request');
      for (const choice of Object.values(value.actions))
        if (choice.backend !== 'chat' && choice.model && !RUNTIME_MODEL.test(choice.model))
          throw new WorkspaceError(400, 'That model name is not valid', 'invalid_request');
      return store.setWritingSettings(value);
    },

    /** Validates a run and claims the note; call `run` on the result to stream it. */
    async begin(input: unknown) {
      if ((input as { action?: unknown } | null)?.action === 'import')
        return beginImport(writingImportInput.parse(input));
      const request = writingRunInput.parse(input);
      if (active.has(request.path)) throw busy();
      const choice = request.backend ?? settings().actions[GROUP[request.action]];
      const model = await availability(choice.backend, choice.model);
      // The check above awaits; another run may have claimed the note meanwhile.
      if (active.has(request.path)) throw busy();
      const note = library.read(request.path);
      if (note.version !== request.baseVersion) throw conflict();
      const baseText = lineFeeds(note.content);
      const mode = request.action === 'draft' ? (request.mode ?? 'prose') : undefined;
      const prepared = assemble({
        library,
        path: request.path,
        offset: request.offset,
        action: request.action,
        selection: request.selection,
        instruction: request.instruction,
        gist: request.gist,
        mode,
        scope: request.scope,
      });
      const fic = library.ficOf(request.path) as string;
      const scope = ficScope(library, fic);
      const proposal: WritingProposal = {
        id: randomUUID(),
        action: request.action,
        mode: prepared.mode,
        path: request.path,
        baseVersion: note.version,
        range: prepared.range,
        original: prepared.original,
        lead: prepared.lead,
        trail: prepared.trail,
        report: null,
        output: '',
        backend: choice.backend,
        model,
        status: 'streaming',
        error: null,
        context: prepared.sections,
        tools: [],
        createdAt: new Date().toISOString(),
      };
      save(proposal);
      const controller = new AbortController();
      active.set(request.path, { proposalId: proposal.id, controller });
      return {
        proposal,
        abort: () => controller.abort(),
        async run(emit: (event: WritingEvent) => Promise<void>) {
          let stored = false;
          const signal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(WRITING_LIMITS.totalMs),
          ]);
          try {
            await emit({ event: 'proposal.started', proposal: { ...proposal } });
            const { result, overLimit } = await generate(proposal, {
              backend: choice.backend,
              model,
              system: prepared.system,
              prompt: prepared.prompt,
              tools: proposal.action === 'summarize' ? [] : vaultTools(library, request.path),
              signal,
              controller,
              emit,
            });
            proposal.output = result.text || proposal.output.trim();
            if (proposal.action === 'continue' || proposal.mode === 'prose') {
              const parts = insertParts(
                baseText.slice(0, proposal.range.from),
                baseText.slice(proposal.range.to),
                proposal.output,
              );
              proposal.lead = parts.lead;
              proposal.trail = parts.trail;
            }
            proposal.status = overLimit
              ? 'failed'
              : result.status === 'completed'
                ? 'ready'
                : result.status;
            proposal.error = overLimit
              ? 'The draft is longer than the limit'
              : (result.error ?? null);
            if (proposal.status === 'ready' && !proposal.output.trim()) proposal.status = 'refused';
            if (proposal.status === 'ready' && proposal.action === 'check') {
              const issues = parseCheck(proposal.output, proposal.original, (name) => {
                const found = library.resolve(name, proposal.path);
                return found && scope.has(found) ? found : null;
              });
              if (issues) proposal.report = { issues };
              else {
                proposal.status = 'failed';
                proposal.error = 'bad_output';
              }
            } else if (proposal.status === 'ready' && proposal.action === 'extract') {
              const report = parseExtract(proposal.output, {
                library,
                fic,
                chapter: proposal.path,
                inScope: scope.has,
              });
              if (report) proposal.report = report;
              else {
                proposal.status = 'failed';
                proposal.error = 'bad_output';
              }
            } else if (proposal.status === 'ready' && proposal.action === 'summarize') {
              // Derived data: stored at once, with the chapter version it describes.
              const summary: WritingSummary = {
                title: chapterTitle(note.content),
                version: proposal.baseVersion,
                summary: proposal.output.trim(),
                model: proposal.model ?? proposal.backend,
                createdAt: new Date().toISOString(),
              };
              library.summaries.write(proposal.path, JSON.stringify(summary));
              stored = true;
              proposal.status = 'accepted';
            }
          } catch (error) {
            proposal.status = 'failed';
            proposal.error = error instanceof Error ? error.message : 'Generation failed';
          } finally {
            active.delete(request.path);
            try {
              save(proposal);
            } catch {
              // The result still reaches the open page.
            }
          }
          await emit({
            event: proposal.status === 'ready' || stored ? 'proposal.completed' : 'proposal.failed',
            proposal: { ...proposal },
          }).catch(() => {});
        },
      };
    },

    stop(input: unknown): { stopping: true } {
      const { proposalId } = writingStopInput.parse(input);
      for (const entry of active.values())
        if (entry.proposalId === proposalId) {
          entry.controller.abort();
          return { stopping: true };
        }
      throw new WorkspaceError(404, 'That draft is not running');
    },
    list(path: string): WritingProposal[] {
      const found: WritingProposal[] = [];
      for (const id of library.proposals.ids()) {
        try {
          const proposal = load(id);
          if (proposal.path === path) found.push(proposal);
        } catch {
          // An unreadable record is skipped.
        }
        if (found.length >= 20) break;
      }
      return found;
    },
    /** Text results replace a range of the note; Extract takes the indices of changes to apply. */
    accept(
      input: unknown,
    ):
      | { version: string; content: string }
      | WritingAcceptOpsResult
      | { path: string; version: string } {
      const parsed = writingAcceptInput.parse(input);
      const proposal = load(parsed.proposalId);
      if ('ops' in parsed) {
        const report = proposal.report;
        if (proposal.action !== 'extract' || !report || !('ops' in report))
          throw new WorkspaceError(400, 'This result has no changes to apply', 'invalid_request');
        if (proposal.status !== 'ready')
          throw new WorkspaceError(409, 'These changes cannot be applied', 'not_ready');
        const result = applyExtractOps(
          library,
          { fic: library.ficOf(proposal.path) as string, chapter: proposal.path },
          report.ops,
          parsed.ops,
        );
        if (report.ops.every((op) => op.applied)) proposal.status = 'accepted';
        save(proposal);
        return result;
      }
      if ('title' in parsed) {
        const report = proposal.report;
        if (proposal.action !== 'import' || !report || !('note' in report))
          throw new WorkspaceError(400, 'This result is not a note to create', 'invalid_request');
        if (proposal.status !== 'ready')
          throw new WorkspaceError(409, 'This note cannot be created', 'not_ready');
        // The title is the user's to change; the folder is the one the import was made for.
        const folder = report.note.path.split('/').slice(0, -1).join('/');
        const path = `${folder}/${segmentName(parsed.title.replace(/\.md$/i, ''), 'title')}.md`;
        const { version } = library.write({ path, content: parsed.content, baseVersion: null });
        proposal.status = 'accepted';
        proposal.path = path;
        save(proposal);
        return { path, version };
      }
      if (!TEXT_ACTIONS.includes(proposal.action))
        throw new WorkspaceError(400, 'This result is not applied as text', 'invalid_request');
      const { text, baseVersion } = parsed;
      if (!['ready', 'interrupted'].includes(proposal.status) || !proposal.output.trim())
        throw new WorkspaceError(409, 'This draft cannot be accepted', 'not_ready');
      if (active.has(proposal.path)) throw busy();
      const note = library.read(proposal.path);
      if (note.version !== proposal.baseVersion || note.version !== baseVersion) throw conflict();
      const final = text.replace(/^\n+/, '').trimEnd();
      if (!final.trim())
        throw new WorkspaceError(400, 'There is nothing to insert', 'invalid_request');
      const { from, to } = proposal.range;
      // The proposal's range is in the editor's text, which has `\n` line breaks.
      const content = lineFeeds(note.content);
      if (from > to || to > content.length) throw conflict();
      let next: string;
      if (proposal.mode === 'beats') {
        const lead = from > 0 && content[from - 1] !== '\n' ? '\n' : '';
        const block = beatsBlock(final);
        const rest = content.slice(to);
        // A new block is followed by a blank line; a replaced one keeps what followed it.
        const gap = from === to && rest !== '' && !rest.startsWith('\n') ? '\n' : '';
        next = content.slice(0, from) + lead + block + gap + rest;
      } else if (proposal.action === 'improve' || proposal.action === 'rewrite') {
        // The words change; the whitespace around the passage stays as it was.
        const before = /^\s*/.exec(proposal.original)?.[0] ?? '';
        const after = /\s*$/.exec(proposal.original)?.[0] ?? '';
        next = content.slice(0, from) + before + text.trim() + after + content.slice(to);
      } else {
        const before = content.slice(0, from);
        const rest = content.slice(to);
        const { lead, trail } = insertParts(before, rest, final);
        next = before + lead + final + trail + rest;
      }
      const { version } = library.write({
        path: proposal.path,
        content: next,
        baseVersion: note.version,
      });
      proposal.status = 'accepted';
      save(proposal);
      return { version, content: next };
    },
    /** Each chapter of the fic that holds `path`, with whether its summary is current. */
    summaries(path: string): WritingChapterSummary[] {
      const fic = library.ficOf(path);
      if (!fic) throw new WorkspaceError(400, 'This is not inside a fic folder', 'invalid_request');
      return library.list(`${fic}/Chapters`).map((chapter) => {
        const stored = readSummary(library, chapter);
        let status: WritingChapterSummary['status'] = 'none';
        if (stored) status = stored.version === library.read(chapter).version ? 'current' : 'stale';
        return {
          path: chapter,
          status,
          summary: stored?.summary ?? null,
          createdAt: stored?.createdAt ?? null,
        };
      });
    },
    discard(input: unknown): { discarded: true } {
      const { proposalId } = writingDiscardInput.parse(input);
      const proposal = load(proposalId);
      if (active.has(proposal.path) && active.get(proposal.path)?.proposalId === proposal.id)
        throw new WorkspaceError(409, 'Stop the draft first', 'busy');
      if (proposal.status !== 'accepted') {
        proposal.status = 'discarded';
        save(proposal);
      }
      return { discarded: true };
    },
  };
}
export type WritingAi = ReturnType<typeof createWritingAi>;
