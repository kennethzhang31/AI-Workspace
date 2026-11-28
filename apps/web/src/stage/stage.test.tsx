import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentsStage, ApprovalsStage, ChatStage, HomeStage, MailStage } from './index';

// Server rendering and tests have no DOM: each export must render only its
// reserved placeholder, with its label, and never throw.
const exports = { HomeStage, ApprovalsStage, ChatStage, MailStage, AgentsStage };

describe('stage placeholders', () => {
  for (const [name, Component] of Object.entries(exports)) {
    it(`${name} renders its labelled placeholder without a DOM`, () => {
      const html = renderToString(<Component />);
      expect(html).toContain('role="img"');
      expect(html).toContain('aria-label="');
      expect(html).toContain('aiw-host');
      expect(html).not.toContain('ss-stage');
      expect(html).not.toMatch(/<(button|a|input|select|textarea)[\s>]/);
    });
  }
});
