import type { SkillMetadata } from '@ai-workspace/shared';
import { describe, expect, it } from 'vitest';
import {
  closedPicker,
  itemSkill,
  matchingSkills,
  type PickedSkill,
  pickableSkills,
  pickerInput,
  pickerKey,
  skillSendBody,
  staleSkill,
} from './skill-picker';

const hash = (char: string) => char.repeat(64);
const skill = (overrides: Partial<SkillMetadata> & { name: string }): SkillMetadata => ({
  id: hash(overrides.name.charAt(0)),
  description: `${overrides.name} things`,
  runtime: 'codex',
  scope: 'personal',
  path: `/x/${overrides.name}/SKILL.md`,
  contentHash: hash('c'),
  status: 'ok',
  error: null,
  ambiguous: false,
  ...overrides,
});

describe('which skills a composer offers', () => {
  const skills = [
    skill({ name: 'deploy' }),
    skill({ name: 'broken', status: 'invalid', error: 'Missing description' }),
    skill({ name: 'twin', runtime: 'claude', ambiguous: true }),
    skill({ name: 'claude-user', runtime: 'claude' }),
    skill({ name: 'claude-local', runtime: 'claude', scope: 'project' }),
  ];

  it('keeps this runtime, valid and unambiguous skills, sorted by name', () => {
    expect(
      pickableSkills(skills, { runtime: 'codex', restricted: false }).map((s) => s.name),
    ).toEqual(['deploy']);
    expect(
      pickableSkills(skills, { runtime: 'claude', restricted: false }).map((s) => s.name),
    ).toEqual(['claude-local', 'claude-user']);
  });

  it('drops Claude project skills in a read-only session, which Claude Code does not load', () => {
    expect(
      pickableSkills(skills, { runtime: 'claude', restricted: true }).map((s) => s.name),
    ).toEqual(['claude-user']);
  });

  it('filters by name, names that start with the query first, and lists all without a query', () => {
    const list = [
      skill({ name: 'pre-deploy' }),
      skill({ name: 'deploy' }),
      skill({ name: 'slides' }),
    ];
    expect(matchingSkills(list, 'dep').map((s) => s.name)).toEqual(['deploy', 'pre-deploy']);
    expect(matchingSkills(list, 'zzz')).toEqual([]);
    expect(matchingSkills(list, '').map((s) => s.name)).toEqual(['pre-deploy', 'deploy', 'slides']);
  });
});

describe('the picker in the composer', () => {
  it('opens only when / is typed into an otherwise empty draft', () => {
    const opened = pickerInput(closedPicker, '', '/');
    expect(opened).toEqual({ open: true, query: '', active: 0 });
    expect(pickerInput(closedPicker, 'hello', 'hello/')).toEqual(closedPicker);
    // Pasting a whole slash command into an empty draft does not open the list.
    expect(pickerInput(closedPicker, '', '/deploy now')).toEqual(closedPicker);
  });

  it('filters while typing, and a space or a line break returns to ordinary text', () => {
    const open = pickerInput(closedPicker, '', '/');
    const typed = pickerInput({ ...open, active: 2 }, '/', '/de');
    expect(typed).toEqual({ open: true, query: 'de', active: 0 });
    expect(pickerInput(typed, '/de', '/de ')).toEqual(closedPicker);
    expect(pickerInput(typed, '/de', '/de\n')).toEqual(closedPicker);
  });

  it('stays closed after Escape until the draft is empty and / is typed again', () => {
    const open = pickerInput(closedPicker, '', '/');
    const escaped = pickerKey(open, 'Escape', 3).state;
    expect(escaped).toEqual(closedPicker);
    expect(pickerInput(escaped, '/', '/d')).toEqual(closedPicker);
    expect(pickerInput(escaped, '', '/')).toEqual({ open: true, query: '', active: 0 });
  });

  it('moves with Up and Down, wrapping at both ends', () => {
    const open = pickerInput(closedPicker, '', '/');
    const down = pickerKey(open, 'ArrowDown', 3);
    expect(down).toMatchObject({ handled: true, choose: null, state: { active: 1 } });
    const wrapDown = pickerKey({ ...open, active: 2 }, 'ArrowDown', 3);
    expect(wrapDown.state.active).toBe(0);
    const wrapUp = pickerKey({ ...open, active: 0 }, 'ArrowUp', 3);
    expect(wrapUp.state.active).toBe(2);
  });

  it('chooses the highlighted option with Enter or Tab, and closes', () => {
    const open = { open: true, query: 'd', active: 1 };
    expect(pickerKey(open, 'Enter', 2)).toEqual({ state: closedPicker, handled: true, choose: 1 });
    expect(pickerKey(open, 'Tab', 2)).toEqual({ state: closedPicker, handled: true, choose: 1 });
  });

  it('keeps the highlight in range when the list shrinks', () => {
    expect(pickerKey({ open: true, query: 'x', active: 5 }, 'Enter', 2).choose).toBe(1);
  });

  it('leaves keys alone when there is nothing to choose: Enter sends plain text', () => {
    const open = { open: true, query: 'zzz', active: 0 };
    expect(pickerKey(open, 'Enter', 0)).toMatchObject({ handled: false, choose: null });
    expect(pickerKey(closedPicker, 'Enter', 3)).toMatchObject({ handled: false });
    expect(pickerKey(open, 'a', 3)).toMatchObject({ handled: false });
  });

  it('a plain / message with no matching skill stays ordinary text', () => {
    const typed = pickerInput(pickerInput(closedPicker, '', '/'), '/', '/foo');
    expect(pickerKey(typed, 'Enter', 0).handled).toBe(false);
  });
});

describe('the picked chip', () => {
  const picked: PickedSkill = {
    id: hash('a'),
    name: 'deploy',
    runtime: 'codex',
    contentHash: hash('c'),
    configId: null,
  };

  it('is cleared when the runtime or the agent changes, and says which', () => {
    expect(staleSkill(picked, { runtime: 'codex', configId: null })).toBeNull();
    expect(staleSkill(picked, { runtime: 'claude', configId: null })).toBe('runtime');
    expect(staleSkill(picked, { runtime: 'codex', configId: 'agent-2' })).toBe('agent');
    expect(staleSkill(null, { runtime: 'codex', configId: null })).toBeNull();
  });

  it('sends the installation and the hash it was picked at, and nothing without a chip', () => {
    expect(skillSendBody(picked)).toEqual({
      skill: { installationId: hash('a'), contentHash: hash('c') },
    });
    expect(skillSendBody(null)).toEqual({});
  });

  it('reads the skill a sent message ran with, and ignores anything malformed', () => {
    const stored = { id: hash('a'), name: 'deploy', contentHash: hash('c') };
    expect(itemSkill({ skill: stored })).toEqual(stored);
    expect(itemSkill({ origin: 'coordinator' })).toBeNull();
    expect(itemSkill({ skill: { name: 'deploy' } })).toBeNull();
    expect(itemSkill(null)).toBeNull();
  });
});
