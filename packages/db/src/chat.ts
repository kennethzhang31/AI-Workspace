import { randomUUID } from 'node:crypto';
import {
  CHAT_LIMITS,
  type ChatConversation,
  type ChatErrorCode,
  type ChatHistoryMessage,
  type ChatMessage,
  type ChatToolCall,
  chatCreateInput,
  chatMoveInput,
  chatSendInput,
  WorkspaceError,
} from '@ai-workspace/shared';
import type Database from 'better-sqlite3';

const conversationColumns =
  'id, project_id AS projectId, title, model_id AS modelId, active_response_id AS activeResponseId, created_at AS createdAt, updated_at AS updatedAt';
const messageColumns =
  'id, conversation_id AS conversationId, sequence, role, status, content, thinking, tools, model_id AS modelId, error_code AS errorCode, created_at AS createdAt, updated_at AS updatedAt';
type MessageRow = Omit<ChatMessage, 'tools'> & { tools: string };
const fromRow = (row: MessageRow): ChatMessage => ({ ...row, tools: JSON.parse(row.tools) });
export class ChatStore {
  constructor(
    private readonly sql: Database.Database,
    private readonly now: () => Date,
  ) {}
  private timestamp() {
    return this.now().toISOString();
  }
  private transaction<T>(fn: () => T): T {
    return this.sql.transaction(fn).immediate();
  }
  list(before?: string) {
    // Keyset pages include an explicit cursor; no transcript is loaded by /state.
    const rows = this.sql
      .prepare(
        `SELECT ${conversationColumns} FROM chat_conversations WHERE (? IS NULL OR id < ?) ORDER BY id DESC LIMIT 101`,
      )
      .all(before ?? null, before ?? null) as ChatConversation[];
    return {
      conversations: rows.slice(0, 100),
      nextCursor: rows.length > 100 ? (rows[99]?.id ?? null) : null,
    };
  }
  conversation(id: string): ChatConversation {
    const row = this.sql
      .prepare(`SELECT ${conversationColumns} FROM chat_conversations WHERE id=?`)
      .get(id) as ChatConversation | undefined;
    if (!row) throw new WorkspaceError(404, 'Chat not found');
    return row;
  }
  get(id: string) {
    return {
      conversation: this.conversation(id),
      messages: (
        this.sql
          .prepare(
            `SELECT ${messageColumns} FROM chat_messages WHERE conversation_id=? ORDER BY sequence`,
          )
          .all(id) as MessageRow[]
      ).map(fromRow),
    };
  }
  create(input: unknown, models: readonly string[]) {
    const { modelId } = chatCreateInput.parse(input);
    this.model(modelId, models);
    const id = randomUUID(),
      time = this.timestamp();
    this.sql
      .prepare('INSERT INTO chat_conversations VALUES (?,NULL,?,?,NULL,?,?)')
      .run(id, 'New chat', modelId, time, time);
    return this.conversation(id);
  }
  private model(id: string, models: readonly string[]) {
    if (!models.length) throw new WorkspaceError(503, 'Chat provider is not configured');
    if (!models.includes(id)) throw new WorkspaceError(400, 'Unknown chat model');
  }
  /** Deletes a conversation and its messages; a response still streaming keeps it. */
  delete(id: string) {
    this.transaction(() => {
      if (this.conversation(id).activeResponseId)
        throw new WorkspaceError(409, 'Chat response active');
      this.sql.prepare('DELETE FROM chat_messages WHERE conversation_id=?').run(id);
      this.sql.prepare('DELETE FROM chat_conversations WHERE id=?').run(id);
    });
  }
  move(id: string, input: unknown) {
    const { projectId } = chatMoveInput.parse(input);
    return this.transaction(() => {
      if (this.conversation(id).activeResponseId)
        throw new WorkspaceError(409, 'Chat response active');
      if (!this.sql.prepare('SELECT id FROM projects WHERE id=?').get(projectId))
        throw new WorkspaceError(404, 'Project not found');
      this.sql
        .prepare('UPDATE chat_conversations SET project_id=?, updated_at=? WHERE id=?')
        .run(projectId, this.timestamp(), id);
      return this.conversation(id);
    });
  }
  begin(id: string, input: unknown, models: readonly string[]) {
    const { content, modelId } = chatSendInput.parse(input);
    this.model(modelId, models);
    return this.transaction(() => {
      const { conversation, messages } = this.get(id);
      if (conversation.activeResponseId) throw new WorkspaceError(409, 'Chat response active');
      const history: ChatHistoryMessage[] = [];
      if (conversation.projectId) {
        const project = this.sql
          .prepare('SELECT instructions FROM projects WHERE id=?')
          .get(conversation.projectId) as { instructions: string };
        if (project.instructions) history.push({ role: 'system', content: project.instructions });
      }
      for (let i = 0; i < messages.length - 1; i++) {
        const user = messages[i],
          assistant = messages[i + 1];
        if (
          user?.role === 'user' &&
          user.status === 'complete' &&
          assistant?.role === 'assistant' &&
          assistant.status === 'complete'
        ) {
          history.push(
            { role: 'user', content: user.content },
            { role: 'assistant', content: assistant.content },
          );
        }
      }
      history.push({ role: 'user', content });
      if (
        history.length > CHAT_LIMITS.historyMessages ||
        Buffer.byteLength(JSON.stringify(history)) > CHAT_LIMITS.historyBytes
      )
        throw new WorkspaceError(413, 'Chat history limit reached; start a new chat');
      const time = this.timestamp(),
        sequence = (messages.at(-1)?.sequence ?? 0) + 1;
      const userMessage: ChatMessage = {
        id: randomUUID(),
        conversationId: id,
        sequence,
        role: 'user',
        status: 'complete',
        content,
        thinking: '',
        tools: [],
        modelId,
        errorCode: null,
        createdAt: time,
        updatedAt: time,
      };
      const assistantMessage: ChatMessage = {
        ...userMessage,
        id: randomUUID(),
        sequence: sequence + 1,
        role: 'assistant',
        status: 'streaming',
        content: '',
      };
      const insert = this.sql.prepare(
        'INSERT INTO chat_messages (id,conversation_id,sequence,role,status,content,thinking,tools,model_id,error_code,created_at,updated_at) VALUES (@id,@conversationId,@sequence,@role,@status,@content,@thinking,@tools,@modelId,@errorCode,@createdAt,@updatedAt)',
      );
      insert.run({ ...userMessage, tools: '[]' });
      insert.run({ ...assistantMessage, tools: '[]' });
      const title = messages.length
        ? conversation.title
        : Array.from(content.trim().replace(/\s+/g, ' ')).slice(0, 80).join('');
      this.sql
        .prepare(
          'UPDATE chat_conversations SET active_response_id=?, model_id=?, title=?, updated_at=? WHERE id=?',
        )
        .run(assistantMessage.id, modelId, title, time, id);
      return { conversation: this.conversation(id), userMessage, assistantMessage, history };
    });
  }
  checkpoint(
    id: string,
    responseId: string,
    content: string,
    status: ChatMessage['status'] = 'streaming',
    errorCode: ChatErrorCode | null = null,
    thinking?: string,
    tools?: ChatToolCall[],
  ): ChatMessage {
    if (Buffer.byteLength(content) > CHAT_LIMITS.assistantBytes)
      throw new WorkspaceError(413, 'Response limit');
    // Omitted thinking leaves the saved column untouched.
    if (Buffer.byteLength(thinking ?? '') > CHAT_LIMITS.thinkingBytes)
      throw new WorkspaceError(413, 'Response limit');
    // Omitted tools leave the saved column untouched.
    const savedTools = tools && JSON.stringify(tools);
    if (savedTools && Buffer.byteLength(savedTools) > CHAT_LIMITS.toolsBytes)
      throw new WorkspaceError(413, 'Response limit');
    return this.transaction(() => {
      if (this.conversation(id).activeResponseId !== responseId)
        throw new WorkspaceError(409, 'Stale response');
      const time = this.timestamp();
      const result = this.sql
        .prepare(
          "UPDATE chat_messages SET content=?,thinking=COALESCE(?,thinking),tools=COALESCE(?,tools),status=?,error_code=?,updated_at=? WHERE id=? AND conversation_id=? AND status='streaming'",
        )
        .run(
          content,
          thinking ?? null,
          savedTools ?? null,
          status,
          errorCode,
          time,
          responseId,
          id,
        );
      if (result.changes !== 1) throw new WorkspaceError(409, 'Stale response');
      this.sql
        .prepare(
          'UPDATE chat_conversations SET active_response_id=?,updated_at=? WHERE id=? AND active_response_id=?',
        )
        .run(status === 'streaming' ? responseId : null, time, id, responseId);
      return fromRow(
        this.sql
          .prepare(`SELECT ${messageColumns} FROM chat_messages WHERE id=?`)
          .get(responseId) as MessageRow,
      );
    });
  }
  recover() {
    return this.transaction(() => {
      const time = this.timestamp();
      this.sql
        .prepare(
          "UPDATE chat_messages SET status='interrupted',error_code='engine_restarted',updated_at=? WHERE status='streaming'",
        )
        .run(time);
      this.sql
        .prepare(
          'UPDATE chat_conversations SET active_response_id=NULL,updated_at=? WHERE active_response_id IS NOT NULL',
        )
        .run(time);
    });
  }
}
