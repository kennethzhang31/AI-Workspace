import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { z } from 'zod';
import type { LiveTool } from './live.js';

type Json = Record<string, unknown>;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const KNOWN_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_VERSION = '2025-06-18';

/** The tools an MCP client sees, in the shape `tools/list` returns. */
export function mcpToolList(tools: LiveTool[]) {
  return tools.map((entry) => {
    const { $schema: _, ...inputSchema } = z.toJSONSchema(entry.input) as Record<string, unknown>;
    return { name: entry.name, description: entry.description, inputSchema };
  });
}

/**
 * A minimal MCP server (Streamable HTTP, JSON responses only) that offers the current turn's
 * workspace tools to OpenCode. It listens on loopback and requires a random bearer token.
 */
export interface WorkspaceBridge {
  url: string;
  token: string;
  /** The tools and abort signal of the turn that is running; null between turns. */
  setTurn: (turn: { tools: LiveTool[]; signal: AbortSignal } | null) => void;
  close: () => Promise<void>;
}

export async function startWorkspaceBridge(): Promise<WorkspaceBridge> {
  const token = randomBytes(24).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  let turn: { tools: Map<string, LiveTool>; signal: AbortSignal } | null = null;
  /** Calls still running, by the JSON-RPC ID the client gave them, so a cancel can reach one. */
  const inflight = new Map<string, AbortController>();

  const rpcError = (id: unknown, code: number, message: string) => ({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  });

  const handle = async (message: Json, gone: AbortSignal): Promise<Json | null> => {
    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : '';
    const params = (
      message.params && typeof message.params === 'object' ? message.params : {}
    ) as Json;
    if (id === undefined) {
      // A notification gets no reply; a cancel stops the call it names.
      if (method === 'notifications/cancelled' && params.requestId !== undefined)
        inflight.get(String(params.requestId))?.abort();
      return null;
    }
    switch (method) {
      case 'initialize': {
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: KNOWN_VERSIONS.includes(asked) ? asked : DEFAULT_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'ai_workspace', version: '0.0.0' },
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: mcpToolList([...(turn?.tools.values() ?? [])]) },
        };
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const entry = turn?.tools.get(name);
        if (!turn || !entry) return rpcError(id, -32602, `Unknown tool: ${name}`);
        const parsed = entry.input.safeParse(params.arguments ?? {});
        const reply = (text: string, isError: boolean) => ({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text }], isError },
        });
        if (!parsed.success)
          return reply(`Invalid arguments: ${z.prettifyError(parsed.error)}`, true);
        // The call stops with the turn, a cancel from the client, or a closed connection.
        const call = new AbortController();
        const key = String(id);
        inflight.set(key, call);
        try {
          const result = await entry.call(
            parsed.data,
            AbortSignal.any([turn.signal, call.signal, gone]),
          );
          return reply(result.text, result.isError === true);
        } catch (error) {
          return reply(error instanceof Error ? error.message : 'Tool failed', true);
        } finally {
          if (inflight.get(key) === call) inflight.delete(key);
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  };

  const server: Server = createServer((request, response) => {
    const send = (status: number, body?: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    // Aborts a call whose client hung up before the answer was written.
    const gone = new AbortController();
    response.on('close', () => {
      if (!response.writableEnded) gone.abort();
    });
    const given = Buffer.from(request.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return send(401, { error: 'Unauthorized' });
    if (request.method !== 'POST') return send(405, { error: 'Method not allowed' });
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        if (!rejected) {
          rejected = true;
          send(413, { error: 'Request too large' });
          request.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (rejected) return;
      void (async () => {
        let message: unknown;
        try {
          message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return send(400, rpcError(null, -32700, 'Parse error'));
        }
        if (!message || typeof message !== 'object' || Array.isArray(message))
          return send(400, rpcError(null, -32600, 'Invalid request'));
        const reply = await handle(message as Json, gone.signal);
        if (reply === null) return send(202);
        send(200, reply);
      })().catch(() => {
        if (!response.headersSent) send(500, rpcError(null, -32603, 'Internal error'));
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    setTurn: (next) => {
      turn = next
        ? { tools: new Map(next.tools.map((entry) => [entry.name, entry])), signal: next.signal }
        : null;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
