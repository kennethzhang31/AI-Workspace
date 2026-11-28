import type { AgentRuntime, Approval, RunStatus } from '@ai-workspace/shared';
import { sql } from 'drizzle-orm';
import {
  check,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  // Retain the original NOT NULL column so migration never rebuilds a referenced table.
  legacyPath: text('path').notNull().default(''),
  path: text('directory'),
  instructions: text('instructions').notNull().default(''),
  createdAt: text('created_at').notNull(),
});
export const projectView = {
  id: projects.id,
  name: projects.name,
  path: projects.path,
  instructions: projects.instructions,
  createdAt: projects.createdAt,
};
export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey().notNull(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id),
  title: text('title').notNull(),
  createdAt: text('created_at').notNull(),
  parentSessionId: text('parent_session_id'),
});
export const chatConversations = sqliteTable('chat_conversations', {
  id: text('id').primaryKey().notNull(),
  projectId: text('project_id').references(() => projects.id),
  title: text('title').notNull(),
  modelId: text('model_id').notNull(),
  activeResponseId: text('active_response_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});
export const chatMessages = sqliteTable(
  'chat_messages',
  {
    id: text('id').primaryKey().notNull(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => chatConversations.id),
    sequence: integer('sequence').notNull(),
    role: text('role').$type<'user' | 'assistant'>().notNull(),
    status: text('status').$type<'complete' | 'streaming' | 'interrupted' | 'failed'>().notNull(),
    content: text('content').notNull(),
    thinking: text('thinking').notNull().default(''),
    tools: text('tools').notNull().default('[]'),
    modelId: text('model_id').notNull(),
    errorCode: text('error_code'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('chat_message_sequence').on(table.conversationId, table.sequence),
    uniqueIndex('one_streaming_chat_response')
      .on(table.conversationId)
      .where(sql`${table.status}='streaming'`),
    check('chat_role', sql`${table.role} IN ('user','assistant')`),
    check('chat_status', sql`${table.status} IN ('complete','streaming','interrupted','failed')`),
    check('chat_sequence', sql`${table.sequence}>0`),
    check(
      'chat_streaming_assistant',
      sql`${table.status} != 'streaming' OR ${table.role} = 'assistant'`,
    ),
  ],
);
export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey().notNull(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    /** Live rows may be OpenCode; managed rows are Claude or Codex. */
    runtime: text('runtime').$type<AgentRuntime>().notNull(),
    status: text('status').$type<RunStatus>().notNull(),
    incarnationId: text('incarnation_id'),
    configVersion: integer('config_version').notNull().default(1),
    createdAt: text('created_at').notNull(),
    /** `live`: a runner unit hosting a live session agent; never holds the managed slot. */
    kind: text('kind').$type<'managed' | 'live'>().notNull().default('managed'),
  },
  (table) => [
    check('run_runtime', sql`${table.runtime} IN ('claude','codex','opencode')`),
    check(
      'run_managed_runtime',
      sql`${table.kind}='live' OR ${table.runtime} IN ('claude','codex')`,
    ),
    check(
      'run_status',
      sql`${table.status} IN ('created','running','cancelPending','cancelled','completed','failed','runtimeUnavailable')`,
    ),
    uniqueIndex('one_active_run_per_project')
      .on(table.projectId)
      .where(
        sql`${table.status} IN ('created','running','cancelPending') AND ${table.kind}='managed'`,
      ),
  ],
);
export const incarnations = sqliteTable('incarnations', {
  id: text('id').primaryKey().notNull(),
  runId: text('run_id')
    .notNull()
    .references(() => runs.id),
  lastSequence: integer('last_sequence').notNull().default(0),
});
export const managedRuns = sqliteTable(
  'managed_runs',
  {
    runId: text('run_id')
      .primaryKey()
      .notNull()
      .references(() => runs.id),
    incarnationId: text('incarnation_id').notNull(),
    unitName: text('unit_name').notNull(),
    prompt: text('prompt').notNull(),
    instructions: text('instructions').notNull(),
    profile: text('profile', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    invocationId: text('invocation_id'),
    directory: text('directory'),
    rootDev: text('root_dev'),
    rootIno: text('root_ino'),
  },
  (table) => [
    uniqueIndex('managed_incarnation_identity').on(table.incarnationId),
    uniqueIndex('managed_unit_identity').on(table.unitName),
    check('managed_prompt_bound', sql`length(${table.prompt}) BETWEEN 1 AND 8000`),
    check('managed_instructions_bound', sql`length(${table.instructions}) <= 8000`),
  ],
);
export const approvals = sqliteTable(
  'approvals',
  {
    id: text('id').primaryKey().notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id),
    incarnationId: text('incarnation_id')
      .notNull()
      .references(() => incarnations.id),
    requestId: text('request_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    operation: text('operation', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    expiresAt: text('expires_at').notNull(),
    consumedAt: text('consumed_at'),
    status: text('status').$type<Approval['status']>().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    check('approval_status', sql`${table.status} IN ('pending','approved','denied','invalidated')`),
    uniqueIndex('approval_request_identity').on(table.runId, table.incarnationId, table.requestId),
  ],
);
export const activity = sqliteTable('activity', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  type: text('type').notNull(),
  runId: text('run_id').references(() => runs.id),
  createdAt: text('created_at').notNull(),
  data: text('data', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
});
export const runnerEvents = sqliteTable(
  'runner_events',
  {
    incarnationId: text('incarnation_id')
      .notNull()
      .references(() => incarnations.id),
    sequence: integer('sequence').notNull(),
    payload: text('payload').notNull(),
  },
  (table) => [primaryKey({ columns: [table.incarnationId, table.sequence] })],
);
export const runnerCredentials = sqliteTable(
  'runner_credentials',
  {
    tokenHash: text('token_hash').primaryKey().notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id),
    incarnationId: text('incarnation_id')
      .notNull()
      .references(() => incarnations.id),
    expiresAt: text('expires_at').notNull(),
    revokedAt: text('revoked_at'),
  },
  (table) => [uniqueIndex('runner_credential_scope').on(table.runId, table.incarnationId)],
);

export const runView = {
  id: runs.id,
  sessionId: runs.sessionId,
  runtime: runs.runtime,
  status: runs.status,
  incarnationId: runs.incarnationId,
  createdAt: runs.createdAt,
};
