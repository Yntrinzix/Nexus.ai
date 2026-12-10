import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { terminalCsp } from './csp';

const EXPECTED =
  "default-src 'none'; script-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

// Byte-identical to origin/main at af6af91.
const BOARD_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";

describe('AC-T4 terminal CSP', () => {
  it('AC-T4.1 is the exact string', () => {
    expect(terminalCsp()).toBe(EXPECTED);
  });
  it('AC-T4.2 keeps script-src strict and connect-src closed', () => {
    const csp = terminalCsp();
    const dir = (n: string) => csp.split('; ').find((d) => d.startsWith(`${n} `));
    expect(dir('default-src')).toBe("default-src 'none'");
    expect(dir('script-src')).toBe("script-src 'self'");
    expect(dir('connect-src')).toBe("connect-src 'none'");
    expect(dir('style-src-elem')).toBe("style-src-elem 'self' 'unsafe-inline'");
    expect(dir('style-src-attr')).toBe("style-src-attr 'unsafe-inline'");
    expect(dir('img-src')).toBe("img-src 'self' data:");
    expect(csp).not.toMatch(/unsafe-eval/);
  });
});

describe('AC-T4 board CSP unchanged', () => {
  const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
  const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1];
  it('AC-T4.3 board meta CSP matches the main snapshot', () => {
    expect(meta).toBe(BOARD_CSP);
  });
  it('AC-T4.4 board script-src has no unsafe-inline', () => {
    const script = meta?.split('; ').find((d) => d.startsWith('script-src'));
    expect(script).toBeDefined();
    expect(script).not.toContain('unsafe-inline');
  });
});
