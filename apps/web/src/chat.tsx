import {
  CHAT_LIMITS,
  type ChatConfig,
  type ChatConversation,
  type ChatTranscript,
  type Project,
} from '@ai-workspace/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { createApi } from './api';
import { Button } from './button';

type Api = ReturnType<typeof createApi>;
export const chatsKey = ['chats'];
export function useChats(api: Api) {
  return useInfiniteQuery({
    queryKey: chatsKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => api.chats(pageParam, signal),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
export function ChatLinks({
  chats,
  open,
  selectedId,
}: {
  chats: ChatConversation[];
  open: (id: string) => void;
  selectedId?: string;
}) {
  return (
    <>
      {chats.map((chat) => (
        <button
          className={`session-option ${chat.id === selectedId ? 'selected' : ''}`}
          aria-pressed={chat.id === selectedId}
          type="button"
          key={chat.id}
          onClick={() => open(chat.id)}
        >
          {chat.title}
        </button>
      ))}
    </>
  );
}
export function ChatScreen({
  api,
  id,
  projects,
  openProject,
  newChat,
  config,
  configError,
  retryConfig,
  configRetrying,
  creating,
}: {
  api: Api;
  id?: string;
  projects: Project[];
  openProject: (id: string) => void;
  newChat: () => void;
  config?: ChatConfig;
  configError: Error | null;
  retryConfig: () => void;
  configRetrying: boolean;
  creating: boolean;
}) {
  const client = useQueryClient();
  const [sending, setSending] = useState(false);
  const transcript = useQuery({
    queryKey: ['chat', id],
    enabled: !!id && !sending,
    queryFn: ({ signal }) => api.chat(id ?? '', signal),
    refetchInterval: (query) =>
      !sending && query.state.data?.conversation.activeResponseId ? 1000 : false,
    refetchOnWindowFocus: !sending,
  });
  const [draft, setDraft] = useState('');
  const [model, setModel] = useState('');
  const [projectId, setProjectId] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
      controller.current?.abort();
    },
    [],
  );
  const conversation = transcript.data?.conversation;
  const selectedModel = model || conversation?.modelId || config?.models[0] || '';
  const busy = sending || !!conversation?.activeResponseId;
  const move = useMutation({
    mutationFn: () => api.moveChat(id ?? '', projectId),
    onSuccess: (result) => {
      if (!mounted.current) return;
      client.setQueryData<ChatTranscript>(
        ['chat', id],
        (current) => current && { ...current, conversation: result },
      );
      void client.invalidateQueries({ queryKey: chatsKey });
      setNotice(
        'Chat moved. Future messages include the project’s current instructions. No repository access or tools are enabled.',
      );
    },
  });
  const send = async () => {
    if (!id || busy || controller.current || !config?.available || !draft.trim()) return;
    const text = draft;
    const abort = new AbortController();
    controller.current = abort;
    setSending(true);
    setError('');
    let terminal = false;
    try {
      await client.cancelQueries({ queryKey: ['chat', id], exact: true });
      if (!mounted.current || abort.signal.aborted) return;
      await api.sendChat(id, text, selectedModel, abort.signal, (event) => {
        if (!mounted.current || controller.current !== abort) return;
        if (event.event === 'response.started') {
          setDraft('');
          setProgress('Response started.');
          client.setQueryData<ChatTranscript>(['chat', id], (current) => ({
            conversation: event.conversation,
            messages: [
              ...(current?.messages ?? []).filter(
                (item) => item.id !== event.userMessage.id && item.id !== event.assistantMessage.id,
              ),
              event.userMessage,
              event.assistantMessage,
            ],
          }));
          void client.invalidateQueries({ queryKey: chatsKey });
        } else if (event.event === 'response.delta') {
          client.setQueryData<ChatTranscript>(
            ['chat', id],
            (current) =>
              current && {
                ...current,
                messages: current.messages.map((item) =>
                  item.id === event.responseId
                    ? { ...item, content: item.content + event.text }
                    : item,
                ),
              },
          );
        } else {
          terminal = true;
          setProgress(
            event.event === 'response.completed'
              ? 'Response complete.'
              : event.event === 'response.interrupted'
                ? 'Response interrupted. Review the saved reply before sending another message.'
                : 'Response failed. Check engine configuration and the selected model before trying again.',
          );
          client.setQueryData<ChatTranscript>(
            ['chat', id],
            (current) =>
              current && {
                conversation: { ...current.conversation, activeResponseId: null },
                messages: current.messages.map((item) =>
                  item.id === event.responseId ? event.message : item,
                ),
              },
          );
        }
      });
    } catch (failure) {
      if (mounted.current && !abort.signal.aborted)
        setError(failure instanceof Error ? failure.message : 'Chat interrupted.');
    } finally {
      abort.abort();
      if (mounted.current) {
        if (!terminal)
          setProgress(
            'Response interrupted. Review the saved reply before sending another message.',
          );
        controller.current = null;
        setSending(false);
        await client.invalidateQueries({ queryKey: ['chat', id] });
        void client.invalidateQueries({ queryKey: chatsKey });
      }
    }
  };
  const project = projects.find((item) => item.id === conversation?.projectId);
  return (
    <section className="chat-workspace" aria-label="Chat workspace">
      <output className="fine" aria-live="polite" aria-atomic="true" aria-label="Response status">
        {progress}
      </output>
      {(!config || configError) && (
        <div>
          {configError && (
            <p className="error" role="alert">
              {configError.message}
            </p>
          )}
          <Button
            type="button"
            onClick={retryConfig}
            disabled={configRetrying}
            aria-busy={configRetrying}
            aria-label="Retry Chat configuration"
          >
            {configRetrying ? 'Retrying Chat configuration…' : 'Retry Chat configuration'}
          </Button>
        </div>
      )}
      {!config && !configError && <output>Loading Chat configuration…</output>}
      {config && !config.available && (
        <aside className="notice">
          <div>
            <strong>Chat provider not configured</strong>
            <p>
              Configure AI_WORKSPACE_CHAT_BASE_URL, AI_WORKSPACE_CHAT_API_KEY and
              AI_WORKSPACE_CHAT_MODELS on the engine, then restart it. Existing conversations remain
              readable. Provider credentials stay on the engine.
            </p>
          </div>
        </aside>
      )}
      {!id ? (
        <div className="panel chat-welcome">
          <h2>A place to think things through</h2>
          <p className="muted">
            Saved conversations with your configured models. Chat has no shell, repository access,
            or agent tools.
          </p>
          <Button disabled={!config?.available || creating} onClick={newChat}>
            {creating ? 'Creating…' : 'New chat'}
          </Button>
        </div>
      ) : (
        <>
          {transcript.isPending && <output>Loading conversation…</output>}
          {transcript.isError && (
            <p role="alert" className="error">
              Could not load this conversation.
            </p>
          )}
          {conversation && (
            <>
              <header className="chat-heading">
                <div>
                  <h2>{conversation.title}</h2>
                  <p className="fine">Tools disabled · No repository access</p>
                  {project && (
                    <a
                      href={`/project/${encodeURIComponent(project.id)}`}
                      onClick={(event) => {
                        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                          event.preventDefault();
                          openProject(project.id);
                        }
                      }}
                    >
                      {project.name}
                    </a>
                  )}
                </div>
                <form
                  className="chat-move"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!config?.available || busy || move.isPending || !projectId) return;
                    setNotice('');
                    move.mutate();
                  }}
                >
                  <label htmlFor="chat-project">Move to project</label>
                  <select
                    id="chat-project"
                    value={projectId}
                    onChange={(event) => setProjectId(event.target.value)}
                    disabled={!config?.available || busy || move.isPending}
                  >
                    <option value="">Choose project</option>
                    {projects.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="submit"
                    variant="secondary"
                    disabled={!config?.available || !projectId || busy || move.isPending}
                  >
                    Move chat
                  </Button>
                </form>
              </header>
              {notice && <output className="notice">{notice}</output>}
              {move.isError && (
                <p role="alert" className="error">
                  Could not move chat. Stop the response and check the project.
                </p>
              )}
              <ol className="chat-transcript" aria-label="Conversation messages">
                {transcript.data?.messages.map((item) => (
                  <li className={`chat-message chat-${item.role}`} key={item.id}>
                    <header>
                      <strong>{item.role === 'user' ? 'You' : 'Assistant'}</strong>
                      <span className="fine">
                        {item.modelId} · {item.status === 'complete' ? 'Saved' : item.status}
                        {item.errorCode ? ` · ${item.errorCode}` : ''}
                      </span>
                    </header>
                    <p>
                      {item.content ||
                        (item.status === 'streaming' ? 'Waiting for reply…' : 'No reply content')}
                    </p>
                  </li>
                ))}
              </ol>
              <form
                className="chat-composer panel"
                onSubmit={(event) => {
                  event.preventDefault();
                  void send();
                }}
              >
                <label htmlFor="chat-model">Model for next message</label>
                <select
                  id="chat-model"
                  value={selectedModel}
                  onChange={(event) => setModel(event.target.value)}
                  disabled={busy || !config?.available}
                >
                  {!config?.models.includes(selectedModel) && selectedModel && (
                    <option value={selectedModel}>{selectedModel} (unavailable)</option>
                  )}
                  {config?.models.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
                <label htmlFor="chat-message">Message</label>
                <textarea
                  id="chat-message"
                  rows={4}
                  maxLength={CHAT_LIMITS.userChars}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  disabled={!config?.available || busy}
                  placeholder="Ask a question…"
                />
                <div className="actions">
                  <Button
                    type="submit"
                    disabled={
                      !config?.available ||
                      busy ||
                      !draft.trim() ||
                      !config.models.includes(selectedModel)
                    }
                  >
                    Send
                  </Button>
                  {busy && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        if (conversation.activeResponseId)
                          void api
                            .stopChat(conversation.id, conversation.activeResponseId)
                            .catch(() => {
                              if (mounted.current)
                                setError('Could not stop response. Refresh to check its status.');
                            });
                        else controller.current?.abort();
                      }}
                    >
                      Stop
                    </Button>
                  )}
                  <span className="fine">
                    {sending ? 'Receiving reply…' : 'Plain text · No automatic resend'}
                  </span>
                </div>
                {error && (
                  <p className="error" role="alert">
                    {error}
                  </p>
                )}
              </form>
            </>
          )}
        </>
      )}
    </section>
  );
}
