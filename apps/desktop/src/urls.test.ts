import { describe, expect, it } from 'vitest';
import { engineUrl, isAllowedUrl, isExternalHttpUrl, isLoopbackHttpUrl } from './urls.js';

describe('url rules', () => {
  it('accepts only http on 127.0.0.1', () => {
    expect(isLoopbackHttpUrl('http://127.0.0.1:3001')).toBe(true);
    expect(isLoopbackHttpUrl('http://127.0.0.1:3999/x')).toBe(true);
    for (const bad of [
      'http://localhost:3001',
      'http://[::1]:3001',
      'https://127.0.0.1:3001',
      'http://example.com',
      'http://127.0.0.1.evil.com',
      'http://user@127.0.0.1',
      'file:///etc/passwd',
      'nonsense',
    ])
      expect(isLoopbackHttpUrl(bad)).toBe(false);
  });
  it('falls back to the default engine url', () => {
    expect(engineUrl(undefined)).toBe('http://127.0.0.1:3001');
    expect(engineUrl('http://example.com')).toBe('http://127.0.0.1:3001');
    expect(engineUrl('http://localhost:3999/path')).toBe('http://127.0.0.1:3001');
    expect(engineUrl('http://127.0.0.1:3999/path')).toBe('http://127.0.0.1:3999');
  });
  it('allows only the engine origin and the offline page', () => {
    const origin = 'http://127.0.0.1:3001';
    expect(isAllowedUrl('http://127.0.0.1:3001/projects/1', origin)).toBe(true);
    expect(isAllowedUrl('http://127.0.0.1:3002/', origin)).toBe(false);
    expect(isAllowedUrl('https://example.com', origin)).toBe(false);
    expect(isAllowedUrl('data:text/html,x', origin)).toBe(false);
    expect(isAllowedUrl('data:text/html,x', origin, 'data:text/html,x')).toBe(true);
    expect(isAllowedUrl('data:text/html,y', origin, 'data:text/html,x')).toBe(false);
  });
  it('opens only http(s) links externally', () => {
    expect(isExternalHttpUrl('https://example.com')).toBe(true);
    expect(isExternalHttpUrl('http://example.com')).toBe(true);
    expect(isExternalHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isExternalHttpUrl('javascript:alert(1)')).toBe(false);
  });
});
