export const REPO_TOOL_NAMES = ['repo_list', 'repo_read', 'repo_write'] as const;
export type RepositoryToolName = (typeof REPO_TOOL_NAMES)[number];
export type RepositoryToolHandler = (
  name: RepositoryToolName,
  args: unknown,
  callId: string,
  signal?: AbortSignal,
) => Promise<{ success: boolean; text: string }>;
export const REPO_TOOL_SPECS = [
  {
    type: 'function',
    name: 'repo_list',
    description:
      'List immediate entries in the attached project directory. Protected paths and symlinks are unavailable.',
    deferLoading: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative directory path; use . for the project root.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'repo_read',
    description:
      'Read a bounded UTF-8 file in the attached project and return content and sha256. Protected paths and symlinks are unavailable.',
    deferLoading: false,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'repo_write',
    description:
      'Propose a bounded complete UTF-8 file write. Every write waits for exact human approval. expectedSha256 must match repo_read, or null for a new file. Never retry an uncertain write.',
    deferLoading: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        expectedSha256: { type: ['string', 'null'] },
      },
      required: ['path', 'content', 'expectedSha256'],
      additionalProperties: false,
    },
  },
] as const;
