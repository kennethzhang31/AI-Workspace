import { describe, expect, it } from 'vitest';
import {
  agentConfigInput,
  agentSendInput,
  coordinatedSessionInput,
  reviewPassInput,
  runtimeName,
} from '../src/index.js';

describe('OpenCode runtime', () => {
  it('is allowed for single agents, coordinators, agent configs and review passes', () => {
    expect(agentSendInput.safeParse({ text: 'hi', runtime: 'opencode' }).success).toBe(true);
    expect(coordinatedSessionInput.safeParse({ text: 'hi', runtime: 'opencode' }).success).toBe(
      true,
    );
    expect(reviewPassInput.safeParse({ runtime: 'opencode' }).success).toBe(true);
    expect(agentConfigInput.safeParse({ name: 'a', runtime: 'opencode' }).success).toBe(true);
    expect(agentConfigInput.safeParse({ name: 'a', runtime: 'other' }).success).toBe(false);
  });
  it('names each runtime', () => {
    expect(['codex', 'claude', 'opencode'].map(runtimeName)).toEqual([
      'Codex',
      'Claude Code',
      'OpenCode',
    ]);
  });
});
