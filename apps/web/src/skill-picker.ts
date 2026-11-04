import type { AgentItemSkill, AgentRuntime, SkillMetadata } from '@ai-workspace/shared';

/** The skill chip above the composer: what the next send will run, with the hash it was picked at. */
export interface PickedSkill {
  id: string;
  name: string;
  runtime: AgentRuntime;
  contentHash: string;
  /** The agent config the session had when the skill was picked; null when it had none. */
  configId: string | null;
}

export interface PickerState {
  open: boolean;
  query: string;
  active: number;
}
export const closedPicker: PickerState = { open: false, query: '', active: 0 };

/**
 * Skills a composer can run: this runtime's, valid and unambiguous. A read-only session also
 * drops Claude project skills, which Claude Code does not load there.
 */
export function pickableSkills(
  skills: SkillMetadata[],
  options: { runtime: AgentRuntime; restricted: boolean },
): SkillMetadata[] {
  return skills
    .filter(
      (skill) =>
        skill.runtime === options.runtime &&
        skill.status === 'ok' &&
        !skill.ambiguous &&
        !(options.restricted && skill.runtime === 'claude' && skill.scope === 'project'),
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Names containing the query; names that start with it come first. No query lists them all. */
export function matchingSkills(skills: SkillMetadata[], query: string): SkillMetadata[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return skills;
  return skills
    .filter((skill) => skill.name.toLowerCase().includes(needle))
    .sort(
      (a, b) =>
        Number(!a.name.toLowerCase().startsWith(needle)) -
        Number(!b.name.toLowerCase().startsWith(needle)),
    );
}

/** The draft changed from `previous` to `next`. Only `/` typed into an empty draft opens it. */
export function pickerInput(state: PickerState, previous: string, next: string): PickerState {
  if (!state.open && previous === '' && next === '/') return { open: true, query: '', active: 0 };
  // Still one token after the slash; a space or a line break means ordinary text again.
  if (state.open && /^\/\S*$/.test(next)) {
    const query = next.slice(1);
    return query === state.query ? state : { open: true, query, active: 0 };
  }
  return closedPicker;
}

export type PickerKey = 'ArrowDown' | 'ArrowUp' | 'Enter' | 'Tab' | 'Escape';

/**
 * A key pressed in the composer. Handled keys take the key from the textarea; `choose` is the
 * index of the option to pick, if any. With no matches nothing is handled, so Enter sends text.
 */
export function pickerKey(
  state: PickerState,
  key: string,
  count: number,
): { state: PickerState; handled: boolean; choose: number | null } {
  const none = { state, handled: false, choose: null };
  if (!state.open || count === 0) return none;
  const active = Math.min(state.active, count - 1);
  switch (key as PickerKey) {
    case 'ArrowDown':
      return { state: { ...state, active: (active + 1) % count }, handled: true, choose: null };
    case 'ArrowUp':
      return {
        state: { ...state, active: (active - 1 + count) % count },
        handled: true,
        choose: null,
      };
    case 'Enter':
    case 'Tab':
      return { state: closedPicker, handled: true, choose: active };
    case 'Escape':
      return { state: closedPicker, handled: true, choose: null };
    default:
      return none;
  }
}

/** The chip's skill no longer runs in this session: another runtime, or another agent config. */
export function staleSkill(
  picked: PickedSkill | null,
  current: { runtime: AgentRuntime; configId: string | null },
): 'runtime' | 'agent' | null {
  if (!picked) return null;
  if (picked.runtime !== current.runtime) return 'runtime';
  if (picked.configId !== current.configId) return 'agent';
  return null;
}

/** The send body's skill, identified by installation and the hash the person picked. */
export function skillSendBody(picked: PickedSkill | null) {
  return picked ? { skill: { installationId: picked.id, contentHash: picked.contentHash } } : {};
}

/** The skill a sent message ran with, from its stored item data. */
export function itemSkill(data: unknown): AgentItemSkill | null {
  const skill = data && typeof data === 'object' ? (data as { skill?: unknown }).skill : null;
  if (!skill || typeof skill !== 'object') return null;
  const { id, name, contentHash } = skill as Partial<AgentItemSkill>;
  return typeof id === 'string' && typeof name === 'string' && typeof contentHash === 'string'
    ? { id, name, contentHash }
    : null;
}
