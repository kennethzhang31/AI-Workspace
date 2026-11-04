import type {
  MailAccount,
  MailAccountInput,
  MailFolderRole,
  MailMessage,
  MailMessageSummary,
} from '@ai-workspace/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import DOMPurify from 'dompurify';
import {
  Archive,
  ArrowLeft,
  Inbox,
  type LucideIcon,
  Mail,
  Paperclip,
  RefreshCw,
  Settings,
  Star,
  Trash2,
} from 'lucide-react';
import {
  type ButtonHTMLAttributes,
  type FormEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { createApi, MailCompose, MailConfig } from './api';
import { Button } from './button';
import { Modal } from './modal';
import { MailStage } from './stage';
import './mail.css';

type Api = ReturnType<typeof createApi>;
type Folder = MailFolderRole | 'starred';
const folders: { id: Folder; label: string }[] = [
  { id: 'inbox', label: 'Inbox' },
  { id: 'starred', label: 'Starred' },
  { id: 'sent', label: 'Sent' },
  { id: 'drafts', label: 'Drafts' },
  { id: 'archive', label: 'Archive' },
  { id: 'trash', label: 'Trash' },
];
const configKey = ['mail', 'config'] as const;
const errorText = (error: unknown) => (error instanceof Error ? error.message : 'Request failed');
const shortDate = (value: string) => {
  const date = new Date(value);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
};
const person = (address: { name: string; address: string } | null | undefined) =>
  address ? address.name || address.address : 'Unknown';
const longDate = (value: string) =>
  new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const icons = {
  star: Star,
  clip: Paperclip,
  unread: Mail,
  archive: Archive,
  inbox: Inbox,
  trash: Trash2,
  back: ArrowLeft,
  sync: RefreshCw,
  settings: Settings,
} satisfies Record<string, LucideIcon>;
function MailIcon({ name, filled }: { name: keyof typeof icons; filled?: boolean }) {
  const Icon = icons[name];
  return (
    <Icon
      className="mail-icon"
      size={16}
      strokeWidth={1.5}
      fill={filled ? 'currentColor' : 'none'}
      aria-hidden="true"
    />
  );
}
function IconAction({
  icon,
  label,
  filled,
  ...props
}: { icon: keyof typeof icons; label: string; filled?: boolean } & Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children'
>) {
  return (
    <button type="button" className="mail-icon-button" aria-label={label} title={label} {...props}>
      <MailIcon name={icon} filled={filled} />
    </button>
  );
}
const splitAddresses = (value: string) =>
  value
    .split(/[,;\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);

type Draft = MailCompose & { cc: string[]; bcc: string[]; subject: string; text: string };
/** The composer contents for replying to or forwarding a message. */
export function replyDraft(
  message: MailMessage,
  mode: 'reply' | 'replyAll' | 'forward',
  me: string,
): Draft {
  const quoted = message.text
    .trim()
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  const prefix = mode === 'forward' ? 'Fwd: ' : 'Re: ';
  const subject = new RegExp(`^${prefix}`, 'i').test(message.subject)
    ? message.subject
    : `${prefix}${message.subject}`;
  if (mode === 'forward')
    return {
      accountId: message.accountId,
      to: [],
      cc: [],
      bcc: [],
      subject,
      text: `\n\n---------- Forwarded message ----------\nFrom: ${person(message.from)} <${message.from?.address ?? ''}>\nDate: ${new Date(message.date).toLocaleString()}\nSubject: ${message.subject}\n\n${message.text.trim()}`,
      forward: message.id,
    };
  const mine = (address: string) => address.toLowerCase() === me.toLowerCase();
  // Replying to your own sent message goes back to its recipients.
  const fromMe = message.from ? mine(message.from.address) : false;
  const to = fromMe
    ? message.to.map((item) => item.address).filter((address) => !mine(address))
    : [message.from?.address ?? ''].filter(Boolean);
  const others =
    mode === 'replyAll'
      ? [...(fromMe ? [] : message.to), ...message.cc]
          .map((item) => item.address)
          .filter((address) => !mine(address) && !to.includes(address))
      : [];
  return {
    accountId: message.accountId,
    to,
    cc: others,
    bcc: [],
    subject,
    text: `\n\nOn ${new Date(message.date).toLocaleString()}, ${person(message.from)} wrote:\n${quoted}`,
    replyTo: message.id,
  };
}

export function MailView({ api }: { api: Api }) {
  const client = useQueryClient();
  const config = useQuery({
    queryKey: configKey,
    queryFn: ({ signal }) => api.mail.config(signal),
    refetchInterval: 60_000,
  });
  const [folder, setFolder] = useState<Folder>('inbox');
  const [accountId, setAccountId] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [threadId, setThreadId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const refresh = () => void client.invalidateQueries({ queryKey: ['mail'] });
  const sync = useMutation({ mutationFn: () => api.mail.sync(), onSettled: refresh });

  if (config.isPending) return <p className="muted">Loading mail…</p>;
  if (config.isError)
    return (
      <div role="alert" className="error">
        Mail is unavailable: {errorText(config.error)}
      </div>
    );
  const { accounts } = config.data;
  if (!accounts.length)
    return (
      <div className="empty-stage mail-first-run">
        <section className="mail-welcome mail-link panel">
          <h2>Link a mail account</h2>
          <p className="muted">
            Mail signs in over IMAP and SMTP with an app password, kept in your system keychain.
            Mail stays on this machine.
          </p>
          <AccountForm api={api} onAdded={refresh} />
        </section>
        <MailStage />
      </div>
    );
  const compose = (value: Draft) => {
    setDraft(value);
    setThreadId(null);
  };
  return (
    <section className={`mail-view ${draft || threadId ? 'reading' : ''}`} aria-label="Mail">
      <nav className="mail-folders" aria-label="Mail folders">
        <div className="mail-folders-head">
          <Button
            onClick={() =>
              compose({
                accountId: accountId || accounts[0]?.id || '',
                to: [],
                cc: [],
                bcc: [],
                subject: '',
                text: '',
              })
            }
          >
            Compose
          </Button>
          <IconAction
            icon="sync"
            label={sync.isPending ? 'Syncing…' : 'Sync now'}
            onClick={() => sync.mutate()}
            disabled={sync.isPending}
            className={`mail-icon-button ${sync.isPending ? 'spinning' : ''}`}
          />
          <IconAction icon="settings" label="Mail settings" onClick={() => setSettingsOpen(true)} />
        </div>
        <ul>
          {folders.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={`mail-folder ${folder === item.id ? 'selected' : ''}`}
                aria-pressed={folder === item.id}
                onClick={() => {
                  setFolder(item.id);
                  setThreadId(null);
                }}
              >
                {item.label}
              </button>
            </li>
          ))}
        </ul>
        {accounts.length > 1 && (
          <label>
            <span className="fine">Account</span>
            <select value={accountId} onChange={(event) => setAccountId(event.target.value)}>
              <option value="">All accounts</option>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.email}
                </option>
              ))}
            </select>
          </label>
        )}
        {accounts
          .filter((account) => account.lastError)
          .map((account) => (
            <p key={account.id} className="fine mail-account-error">
              {account.email}: {account.lastError}
            </p>
          ))}
      </nav>
      <MessageList
        api={api}
        accounts={accounts}
        folder={folder}
        accountId={accountId}
        query={query}
        search={search}
        setSearch={setSearch}
        submitSearch={() => setQuery(search.trim())}
        selected={threadId}
        open={(message) => {
          if (message.folder === 'drafts') void openDraft(api, message, compose);
          else {
            setDraft(null);
            setThreadId(message.threadId);
          }
        }}
      />
      <div className="mail-reader">
        {(draft || threadId) && (
          <button
            type="button"
            className="link-button mail-back"
            onClick={() => {
              setDraft(null);
              setThreadId(null);
            }}
          >
            <MailIcon name="back" /> {folders.find((item) => item.id === folder)?.label}
          </button>
        )}
        {draft ? (
          <Composer
            key={draft.replyTo ?? draft.forward ?? draft.draftId ?? 'new'}
            api={api}
            config={config.data}
            initial={draft}
            close={() => {
              setDraft(null);
              refresh();
            }}
          />
        ) : threadId ? (
          <Thread
            api={api}
            threadId={threadId}
            accounts={accounts}
            reply={compose}
            closed={() => {
              setThreadId(null);
              refresh();
            }}
          />
        ) : (
          <p className="muted mail-empty">Select a conversation to read</p>
        )}
      </div>
      <SettingsDialog
        api={api}
        config={config.data}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onChange={refresh}
      />
    </section>
  );
}

async function openDraft(api: Api, message: MailMessageSummary, compose: (draft: Draft) => void) {
  const { messages } = await api.mail.thread(message.threadId);
  const full = messages.find((item) => item.id === message.id) ?? messages.at(-1);
  if (!full) return;
  compose({
    accountId: full.accountId,
    to: full.to.map((item) => item.address),
    cc: full.cc.map((item) => item.address),
    bcc: [],
    subject: full.subject,
    text: full.text,
    draftId: full.id,
  });
}

function MessageList({
  api,
  accounts,
  folder,
  accountId,
  query,
  search,
  setSearch,
  submitSearch,
  selected,
  open,
}: {
  api: Api;
  accounts: MailAccount[];
  folder: Folder;
  accountId: string;
  query: string;
  search: string;
  setSearch: (value: string) => void;
  submitSearch: () => void;
  selected: string | null;
  open: (message: MailMessageSummary) => void;
}) {
  const client = useQueryClient();
  const filter = {
    folder: folder === 'starred' ? ('inbox' as const) : folder,
    starred: folder === 'starred',
    accountId: accountId || undefined,
    q: query || undefined,
  };
  const pages = useInfiniteQuery({
    queryKey: ['mail', 'list', filter],
    queryFn: ({ pageParam, signal }) =>
      api.mail.list({ ...filter, before: pageParam ?? undefined }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    refetchInterval: 30_000,
  });
  const older = useMutation({
    mutationFn: async () => {
      if (folder === 'starred') return;
      for (const account of accounts)
        if (!accountId || account.id === accountId) await api.mail.loadOlder(account.id, folder);
    },
    onSettled: () => void client.invalidateQueries({ queryKey: ['mail', 'list'] }),
  });
  const server = useMutation({
    mutationFn: () => api.mail.searchServer(query),
    onSettled: () => void client.invalidateQueries({ queryKey: ['mail', 'list'] }),
  });
  const messages = pages.data?.pages.flatMap((page) => page.messages) ?? [];
  const outgoing = folder === 'sent' || folder === 'drafts';
  return (
    <div className="mail-list">
      <search className="mail-search">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submitSearch();
          }}
        >
          <input
            type="search"
            aria-label="Search mail"
            placeholder="Search mail"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </form>
      </search>
      {pages.isError && <p className="error">{errorText(pages.error)}</p>}
      <ul aria-label="Messages">
        {messages.map((message) => (
          <li key={message.id}>
            <button
              type="button"
              className={`mail-row ${message.seen ? '' : 'unread'} ${selected === message.threadId ? 'selected' : ''}`}
              aria-current={selected === message.threadId ? 'true' : undefined}
              onClick={() => open(message)}
            >
              {!message.seen && (
                <span className="mail-dot">
                  <span className="visually-hidden">Unread</span>
                </span>
              )}
              <span className="mail-row-top">
                <span className="mail-row-from">
                  {outgoing
                    ? `To: ${message.to.map((item) => item.name || item.address).join(', ') || '(no recipients)'}`
                    : person(message.from)}
                </span>
                <time dateTime={message.date}>{shortDate(message.date)}</time>
              </span>
              <span className="mail-row-subject">
                {message.flagged && <MailIcon name="star" filled />}
                <span className="mail-row-subject-text">{message.subject || '(no subject)'}</span>
                {message.hasAttachments && <MailIcon name="clip" />}
              </span>
              <span className="mail-row-snippet fine">{message.snippet}</span>
            </button>
          </li>
        ))}
      </ul>
      {pages.isSuccess && !messages.length && (
        <p className="muted mail-empty">{query ? 'No matches' : 'Nothing here'}</p>
      )}
      <div className="mail-list-more">
        {pages.hasNextPage ? (
          <Button
            variant="secondary"
            onClick={() => void pages.fetchNextPage()}
            disabled={pages.isFetchingNextPage}
          >
            Show more
          </Button>
        ) : query ? (
          <Button variant="secondary" onClick={() => server.mutate()} disabled={server.isPending}>
            {server.isPending ? 'Searching the server…' : 'Search older mail on the server'}
          </Button>
        ) : (
          folder !== 'starred' && (
            <Button variant="secondary" onClick={() => older.mutate()} disabled={older.isPending}>
              {older.isPending ? 'Loading…' : 'Load older mail'}
            </Button>
          )
        )}
        {(older.isError || server.isError) && (
          <p className="error fine">{errorText(older.error ?? server.error)}</p>
        )}
      </div>
    </div>
  );
}

function Thread({
  api,
  threadId,
  accounts,
  reply,
  closed,
}: {
  api: Api;
  threadId: string;
  accounts: MailAccount[];
  reply: (draft: Draft) => void;
  closed: () => void;
}) {
  const client = useQueryClient();
  const thread = useQuery({
    queryKey: ['mail', 'thread', threadId],
    queryFn: ({ signal }) => api.mail.thread(threadId, signal),
  });
  const messages = thread.data?.messages ?? [];
  const latest = messages.at(-1);
  // Opening a conversation reads it.
  const marked = useRef(new Set<string>());
  useEffect(() => {
    for (const message of messages)
      if (!message.seen && !marked.current.has(message.id)) {
        marked.current.add(message.id);
        void api.mail
          .flags(message.id, { seen: true })
          .then(() => client.invalidateQueries({ queryKey: ['mail', 'list'] }));
      }
  }, [messages, api, client]);
  const act = useMutation({
    mutationFn: async (action: 'archive' | 'trash' | 'inbox' | 'star' | 'unread') => {
      if (!latest) return;
      if (action === 'star') return api.mail.flags(latest.id, { flagged: !latest.flagged });
      if (action === 'unread') return api.mail.flags(latest.id, { seen: false });
      return api.mail.move(latest.id, action);
    },
    onSuccess: (_, action) => {
      if (action === 'star') void client.invalidateQueries({ queryKey: ['mail'] });
      else closed();
    },
  });
  if (thread.isPending) return <p className="muted">Loading conversation…</p>;
  if (thread.isError) return <p className="error">{errorText(thread.error)}</p>;
  if (!latest) return null;
  const me = accounts.find((account) => account.id === latest.accountId)?.email ?? '';
  return (
    <article className="mail-thread" aria-label={latest.subject || 'Conversation'}>
      <header className="mail-thread-head">
        <h2>{latest.subject || '(no subject)'}</h2>
        <div className="mail-toolbar">
          <div className="mail-actions">
            <Button onClick={() => reply(replyDraft(latest, 'reply', me))}>Reply</Button>
            <Button variant="secondary" onClick={() => reply(replyDraft(latest, 'replyAll', me))}>
              Reply all
            </Button>
            <Button variant="secondary" onClick={() => reply(replyDraft(latest, 'forward', me))}>
              Forward
            </Button>
          </div>
          <div className="mail-actions mail-actions-quiet">
            <IconAction
              icon="star"
              filled={latest.flagged}
              label={latest.flagged ? 'Unstar' : 'Star'}
              aria-pressed={latest.flagged}
              onClick={() => act.mutate('star')}
              disabled={act.isPending}
            />
            <IconAction
              icon="unread"
              label="Mark unread"
              onClick={() => act.mutate('unread')}
              disabled={act.isPending}
            />
            {latest.folder === 'trash' || latest.folder === 'archive' ? (
              <IconAction
                icon="inbox"
                label="Move to Inbox"
                onClick={() => act.mutate('inbox')}
                disabled={act.isPending}
              />
            ) : (
              <IconAction
                icon="archive"
                label="Archive"
                onClick={() => act.mutate('archive')}
                disabled={act.isPending}
              />
            )}
            {latest.folder !== 'trash' && (
              <IconAction
                icon="trash"
                label="Delete"
                onClick={() => act.mutate('trash')}
                disabled={act.isPending}
              />
            )}
          </div>
        </div>
        {act.isError && <p className="error fine">{errorText(act.error)}</p>}
      </header>
      <ol className="mail-messages">
        {messages.map((message) => (
          <li key={message.id} className="mail-message">
            <header>
              <strong>{person(message.from)}</strong>
              <span className="fine muted">{message.from?.address}</span>
              <time className="fine muted" dateTime={message.date}>
                {longDate(message.date)}
              </time>
              <p className="fine">
                To: {message.to.map((item) => item.address).join(', ')}
                {message.cc.length > 0 && `; Cc: ${message.cc.map((i) => i.address).join(', ')}`}
              </p>
            </header>
            {message.html ? (
              <SafeHtml html={message.html} />
            ) : (
              <pre className="mail-text">{message.text}</pre>
            )}
            {message.attachments.length > 0 && (
              <ul className="mail-attachments" aria-label="Attachments">
                {message.attachments.map((item) => (
                  <li key={item.index}>
                    <MailIcon name="clip" />
                    <a
                      href={api.mail.attachmentUrl(message.id, item.index)}
                      download={item.filename}
                    >
                      {item.filename}
                    </a>{' '}
                    <span className="fine">{Math.max(1, Math.round(item.size / 1024))} KB</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>
    </article>
  );
}

const remoteContent =
  /(?:src|srcset|background)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\//i;
/** Sanitized mail HTML in a script-less sandbox; remote images wait until you allow them. */
export function mailDocument(html: string, loadImages: boolean) {
  const clean = DOMPurify.sanitize(html, {
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'meta', 'link', 'base'],
    FORBID_ATTR: ['ping'],
  });
  const images = loadImages ? 'https: http: data: cid:' : 'data:';
  return {
    remote: remoteContent.test(clean),
    document: `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${images}; font-src data:"><base target="_blank"><style>body{margin:0;font:15px/1.5 system-ui,sans-serif;color:#1c1c1e;background:#fff;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style></head><body>${clean}</body></html>`,
  };
}
function SafeHtml({ html }: { html: string }) {
  const [loadImages, setLoadImages] = useState(false);
  const [height, setHeight] = useState(200);
  const frame = useRef<HTMLIFrameElement>(null);
  const { remote, document } = useMemo(() => mailDocument(html, loadImages), [html, loadImages]);
  return (
    <div className="mail-html">
      {remote && !loadImages && (
        <p className="fine mail-images">
          Remote images are blocked so senders can't track when you read this{' '}
          <button type="button" className="link-button" onClick={() => setLoadImages(true)}>
            Load images
          </button>
        </p>
      )}
      <iframe
        ref={frame}
        title="Message body"
        // No allow-scripts: same-origin only lets the page measure the height.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={document}
        style={{ height }}
        onLoad={() => {
          const body = frame.current?.contentDocument?.documentElement;
          if (body) setHeight(Math.min(body.scrollHeight + 8, 4000));
        }}
      />
    </div>
  );
}

function Composer({
  api,
  config,
  initial,
  close,
}: {
  api: Api;
  config: MailConfig;
  initial: Draft;
  close: () => void;
}) {
  const [accountId, setAccountId] = useState(initial.accountId);
  const [to, setTo] = useState(initial.to.join(', '));
  const [cc, setCc] = useState(initial.cc.join(', '));
  const [bcc, setBcc] = useState(initial.bcc.join(', '));
  const [showCc, setShowCc] = useState(initial.cc.length > 0);
  const [subject, setSubject] = useState(initial.subject);
  const [text, setText] = useState(initial.text);
  const [instruction, setInstruction] = useState('');
  const [files, setFiles] = useState<{ id: string; filename: string; size: number }[]>([]);
  const [draftId, setDraftId] = useState(initial.draftId);
  const [saved, setSaved] = useState<string | null>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const value = (): MailCompose => ({
    accountId,
    to: splitAddresses(to),
    cc: splitAddresses(cc),
    bcc: splitAddresses(bcc),
    subject,
    text,
    replyTo: initial.replyTo,
    forward: initial.forward,
    uploads: files.map((file) => file.id),
    draftId,
  });
  const send = useMutation({ mutationFn: () => api.mail.send(value()), onSuccess: close });
  const save = useMutation({
    mutationFn: () => api.mail.saveDraft(value()),
    onSuccess: (result) => {
      if (result.draftId) setDraftId(result.draftId);
      setSaved(new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
    },
  });
  const upload = useMutation({
    mutationFn: async (list: File[]) => Promise.all(list.map((file) => api.mail.upload(file))),
    onSuccess: (added) => setFiles((current) => [...current, ...added]),
  });
  const generate = useMutation({
    mutationFn: () => api.mail.draftReply(initial.replyTo ?? '', instruction),
    onSuccess: ({ text: reply }) => {
      // The draft replaces whatever is above the quoted thread.
      const quote = initial.text;
      setText(`${reply}${quote}`);
      body.current?.focus();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    send.mutate();
  };
  return (
    <form className="mail-composer" onSubmit={submit} aria-label="Compose message">
      <h2>{initial.replyTo ? 'Reply' : initial.forward ? 'Forward' : 'New message'}</h2>
      {config.accounts.length > 1 && (
        <label>
          From
          <select
            value={accountId}
            onChange={(event) => setAccountId(event.target.value)}
            disabled={Boolean(initial.replyTo || initial.forward)}
          >
            {config.accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} &lt;{account.email}&gt;
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        To
        <input value={to} onChange={(event) => setTo(event.target.value)} autoComplete="email" />
      </label>
      {showCc ? (
        <>
          <label>
            Cc
            <input value={cc} onChange={(event) => setCc(event.target.value)} />
          </label>
          <label>
            Bcc
            <input value={bcc} onChange={(event) => setBcc(event.target.value)} />
          </label>
        </>
      ) : (
        <button type="button" className="link-button fine" onClick={() => setShowCc(true)}>
          Add Cc or Bcc
        </button>
      )}
      <label>
        Subject
        <input value={subject} onChange={(event) => setSubject(event.target.value)} />
      </label>
      {initial.replyTo && (
        <fieldset className="mail-ai">
          <legend>AI reply</legend>
          {config.drafting ? (
            <>
              <input
                aria-label="Instructions for the AI reply"
                placeholder="Optional: “decline politely”, “say yes for Tuesday”"
                value={instruction}
                onChange={(event) => setInstruction(event.target.value)}
              />
              <Button
                variant="secondary"
                onClick={() => generate.mutate()}
                disabled={generate.isPending}
              >
                {generate.isPending
                  ? 'Writing…'
                  : generate.isSuccess
                    ? 'Regenerate'
                    : 'Generate reply'}
              </Button>
              {generate.isError && <p className="error fine">{errorText(generate.error)}</p>}
            </>
          ) : (
            <p className="fine muted">
              Configure an AI endpoint in Mail settings to draft replies. Drafts use your Chat
              provider and a model you choose.
            </p>
          )}
        </fieldset>
      )}
      <label>
        Message
        <textarea
          ref={body}
          rows={14}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <div className="mail-files">
        <label className="button button-secondary">
          Attach files
          <input
            type="file"
            multiple
            hidden
            onChange={(event) => {
              const list = Array.from(event.target.files ?? []);
              event.target.value = '';
              if (list.length) upload.mutate(list);
            }}
          />
        </label>
        {upload.isPending && <span className="fine">Uploading…</span>}
        {upload.isError && <span className="error fine">{errorText(upload.error)}</span>}
        <ul>
          {files.map((file) => (
            <li key={file.id}>
              {file.filename}{' '}
              <span className="fine">{Math.max(1, Math.round(file.size / 1024))} KB</span>{' '}
              <button
                type="button"
                className="link-button fine"
                onClick={() => setFiles((current) => current.filter((item) => item.id !== file.id))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        {initial.forward && <p className="fine muted">The original attachments are included</p>}
      </div>
      {send.isError && <p className="error">{errorText(send.error)}</p>}
      {save.isError && <p className="error fine">{errorText(save.error)}</p>}
      <div className="mail-actions">
        <Button type="submit" disabled={send.isPending || upload.isPending}>
          {send.isPending ? 'Sending…' : 'Send'}
        </Button>
        <Button variant="secondary" onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save draft'}
        </Button>
        <Button variant="secondary" onClick={close}>
          Close
        </Button>
        {saved && <span className="fine muted">Draft saved {saved}</span>}
      </div>
    </form>
  );
}
const presets: Record<
  string,
  Pick<MailAccountInput, 'imapHost' | 'imapPort' | 'smtpHost' | 'smtpPort'>
> = {
  Gmail: { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 },
  iCloud: {
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
  },
  Fastmail: {
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 465,
  },
  Other: { imapHost: '', imapPort: 993, smtpHost: '', smtpPort: 465 },
};
function AccountForm({ api, onAdded }: { api: Api; onAdded: () => void }) {
  const [preset, setPreset] = useState('Gmail');
  const [fields, setFields] = useState({
    name: '',
    email: '',
    password: '',
    ...presets.Gmail,
  } as Omit<MailAccountInput, 'username'>);
  const add = useMutation({
    // App passwords are shown in groups of four; the spaces are not part of them.
    mutationFn: () =>
      api.mail.addAccount({
        ...fields,
        password: fields.password.replace(/\s+/g, ''),
        username: fields.email,
      }),
    onSuccess: () => {
      setFields((current) => ({ ...current, password: '' }));
      onAdded();
    },
  });
  const field = (key: keyof typeof fields, label: string, type = 'text') => (
    <label>
      {label}
      <input
        type={type}
        required
        value={String(fields[key])}
        onChange={(event) =>
          setFields((current) => ({
            ...current,
            [key]: type === 'number' ? Number(event.target.value) : event.target.value,
          }))
        }
      />
    </label>
  );
  return (
    <form
      className="mail-account-form"
      onSubmit={(event) => {
        event.preventDefault();
        add.mutate();
      }}
    >
      <label>
        Provider
        <select
          value={preset}
          onChange={(event) => {
            setPreset(event.target.value);
            setFields((current) => ({ ...current, ...presets[event.target.value] }));
          }}
        >
          {Object.keys(presets).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
      {field('name', 'Your name')}
      {field('email', 'Email address', 'email')}
      {field('password', 'App password', 'password')}
      {preset === 'Gmail' && (
        <p className="fine muted">
          Use an app password, not your Google password. Turn on 2-Step Verification, then create
          one at{' '}
          <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">
            myaccount.google.com/apppasswords
          </a>
          .
        </p>
      )}
      {preset === 'Other' && (
        <div className="mail-servers">
          {field('imapHost', 'IMAP server')}
          {field('imapPort', 'IMAP port', 'number')}
          {field('smtpHost', 'SMTP server')}
          {field('smtpPort', 'SMTP port', 'number')}
        </div>
      )}
      {add.isError && <p className="error">{errorText(add.error)}</p>}
      <Button type="submit" className="mail-submit" disabled={add.isPending}>
        {add.isPending ? 'Signing in…' : 'Link account'}
      </Button>
    </form>
  );
}

function SettingsDialog({
  api,
  config,
  open,
  onClose,
  onChange,
}: {
  api: Api;
  config: MailConfig;
  open: boolean;
  onClose: () => void;
  onChange: () => void;
}) {
  const [model, setModel] = useState(config.settings.draftModelId ?? '');
  const [style, setStyle] = useState(config.settings.style);
  const [adding, setAdding] = useState(false);
  const save = useMutation({
    mutationFn: () => api.mail.saveSettings({ draftModelId: model || null, style }),
    onSuccess: () => {
      onChange();
      onClose();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.mail.removeAccount(id),
    onSuccess: onChange,
  });
  return (
    <Modal
      title="Mail settings"
      id="mail-settings"
      open={open}
      pending={save.isPending}
      onClose={onClose}
    >
      <form
        className="mail-settings"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <h3>AI replies</h3>
        {config.models.length ? (
          <label>
            Draft model
            <select value={model} onChange={(event) => setModel(event.target.value)}>
              <option value="">Off</option>
              {config.models.map((id) => (
                <option key={id}>{id}</option>
              ))}
            </select>
          </label>
        ) : (
          <p className="fine muted">
            No AI endpoint is configured. Set AI_WORKSPACE_CHAT_BASE_URL, _API_KEY and _MODELS for
            the engine, then choose a model here.
          </p>
        )}
        <label>
          Your writing style and signature
          <textarea
            rows={4}
            value={style}
            placeholder="e.g. Short and friendly. Sign off with “Cheers, Kenneth”."
            onChange={(event) => setStyle(event.target.value)}
          />
        </label>
        {save.isError && <p className="error">{errorText(save.error)}</p>}
        <div className="mail-actions">
          <Button type="submit" disabled={save.isPending}>
            Save
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
      <section className="mail-settings">
        <h3>Accounts</h3>
        <ul className="mail-account-list">
          {config.accounts.map((account) => (
            <li key={account.id}>
              <span>
                {account.name} &lt;{account.email}&gt;
                <span className="fine muted">
                  {' '}
                  {account.syncedAt
                    ? `synced ${new Date(account.syncedAt).toLocaleString()}`
                    : 'not synced yet'}
                </span>
              </span>
              <Button
                variant="danger"
                onClick={() => {
                  if (window.confirm(`Unlink ${account.email}? Mail on the server is kept.`))
                    remove.mutate(account.id);
                }}
              >
                Unlink
              </Button>
            </li>
          ))}
        </ul>
        {adding ? (
          <AccountForm
            api={api}
            onAdded={() => {
              setAdding(false);
              onChange();
            }}
          />
        ) : (
          <Button variant="secondary" onClick={() => setAdding(true)}>
            Link another account
          </Button>
        )}
      </section>
    </Modal>
  );
}
