import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { terminalCsp } from './terminal/csp';

describe('terminal.html', () => {
  const html = readFileSync(join(__dirname, 'terminal.html'), 'utf8');
  it('meta CSP is exactly terminalCsp()', () => {
    const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1];
    expect(meta).toBe(terminalCsp());
  });
  it('loads only local script and styles', () => {
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
  });
});
