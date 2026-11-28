import { z } from 'zod';

/** Limits for the read-only skills inventory; the engine scanner enforces them. */
export const SKILL_LIMITS = {
  fileBytes: 2 * 1024 * 1024,
  packageBytes: 32 * 1024 * 1024,
  packageFiles: 1024,
  installationsPerRoot: 500,
  /** Codex rejects longer names, so a skill longer than this cannot be offered by both. */
  nameChars: 64,
  descriptionChars: 1024,
} as const;

/** Skill names are typed after `/`, so they stay to a plain token. */
/** The error code of a refused skill selection, so the composer can tell it from a busy session. */
export const SKILL_ERROR_CODE = 'skill';

export const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'Invalid skill reference');
export const skillIdSchema = sha256Hex;
export const skillContentHashSchema = sha256Hex;
// Defined here rather than imported from agent.ts, which imports this module.
export const skillRuntimeSchema = z.enum(['codex', 'claude', 'opencode']);
export const skillScopeSchema = z.enum(['personal', 'project']);
export const skillStatusSchema = z.enum(['ok', 'invalid']);

/** The skill a person picked with `/` in the composer. Checked against a fresh scan on send. */
export const skillSelectionInput = z
  .object({ installationId: skillIdSchema, contentHash: skillContentHashSchema })
  .strict();
export type SkillSelectionInput = z.output<typeof skillSelectionInput>;

/** A project's folder (the Skills page) or a session's own folder (the composer), never both. */
export const skillListQuery = z
  .object({
    projectId: z.string().min(1).max(200).optional(),
    sessionId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const skillMetadataSchema = z
  .object({
    id: skillIdSchema,
    name: z.string(),
    description: z.string(),
    runtime: skillRuntimeSchema,
    scope: skillScopeSchema,
    /** Absolute path of the installation's SKILL.md, as scanned on this machine. */
    path: z.string(),
    contentHash: skillContentHashSchema,
    status: skillStatusSchema,
    error: z.string().nullable(),
    /** Claude exposes names only, so two installations with one name cannot be told apart. */
    ambiguous: z.boolean(),
  })
  .strict();
export type SkillMetadata = z.output<typeof skillMetadataSchema>;

export interface SkillDetail extends SkillMetadata {
  /** The SKILL.md text as written, shown as plain text. */
  body: string;
}

/** A skill the send path can use: valid, unambiguous, and carried with its exact hash. */
export function skillSelectable(skill: Pick<SkillMetadata, 'status' | 'ambiguous'>): boolean {
  return skill.status === 'ok' && !skill.ambiguous;
}
