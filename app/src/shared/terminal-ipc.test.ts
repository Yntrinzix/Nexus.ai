import { describe, expect, it } from 'vitest';
import {
  isCopyPayload,
  isDetachPayload,
  isInputPayload,
  isResizePayload,
  isTerminalSender,
  MAX_COPY,
  MAX_INPUT,
  TERM_CH,
} from './terminal-ipc';

const URL_T = 'file:///app/build/terminal.html';
const mkView = (id = 7) => ({ webContents: { id, mainFrame: { url: URL_T } } });
const mkEvent = (view: ReturnType<typeof mkView>, over: Record<string, unknown> = {}) => ({
  sender: { id: view.webContents.id },
  senderFrame: view.webContents.mainFrame,
  ...over,
});

const notPlain: unknown[] = [null, undefined, [], [1], 'x', 5, new Map(), new Date()];

describe('AC-T1 channel surface', () => {
  it('AC-T1.1 exposes exactly input/resize/detach/copy, no spawn or generic invoke', () => {
    expect(TERM_CH).toEqual({
      input: 'term:input',
      resize: 'term:resize',
      detach: 'term:detach',
      copy: 'term:copy',
    });
    expect(Object.values(TERM_CH).some((c) => /spawn|start|invoke|kill/.test(c))).toBe(false);
  });
});

describe('AC-T1 term:input', () => {
  it('AC-T1.2 accepts a string up to 64KB', () => {
    expect(isInputPayload({ data: 'ls\r' })).toBe(true);
    expect(isInputPayload({ data: '\x03' })).toBe(true);
    expect(isInputPayload({ data: 'a'.repeat(MAX_INPUT) })).toBe(true);
  });
  it('AC-T1.3 rejects oversize, wrong types, extra keys, non-plain objects', () => {
    expect(isInputPayload({ data: 'a'.repeat(MAX_INPUT + 1) })).toBe(false);
    expect(isInputPayload({ data: 5 })).toBe(false);
    expect(isInputPayload({ data: null })).toBe(false);
    expect(isInputPayload({})).toBe(false);
    expect(isInputPayload({ data: 'x', id: 'pty-1' })).toBe(false);
    for (const v of notPlain) expect(isInputPayload(v)).toBe(false);
    expect(isInputPayload(Object.create({ data: 'x' }))).toBe(false);
  });
});

describe('AC-T1 term:resize', () => {
  it('AC-T1.4 accepts integer bounds cols 10-500, rows 2-200', () => {
    for (const p of [
      { cols: 10, rows: 2 },
      { cols: 500, rows: 200 },
      { cols: 80, rows: 24 },
    ])
      expect(isResizePayload(p)).toBe(true);
  });
  it('AC-T1.5 rejects out-of-range, NaN, floats, negatives, strings, extra keys', () => {
    for (const p of [
      { cols: 9, rows: 24 },
      { cols: 501, rows: 24 },
      { cols: 80, rows: 1 },
      { cols: 80, rows: 201 },
      { cols: Number.NaN, rows: 24 },
      { cols: 80, rows: Number.POSITIVE_INFINITY },
      { cols: 80.5, rows: 24 },
      { cols: -80, rows: 24 },
      { cols: '80', rows: 24 },
      { cols: 80 },
      { cols: 80, rows: 24, extra: 1 },
    ])
      expect(isResizePayload(p)).toBe(false);
    for (const v of notPlain) expect(isResizePayload(v)).toBe(false);
  });
});

describe('AC-T1 term:detach / term:copy', () => {
  it('AC-T1.6 detach takes no payload', () => {
    expect(isDetachPayload(undefined)).toBe(true);
    expect(isDetachPayload({})).toBe(false);
    expect(isDetachPayload({ id: 'x' })).toBe(false);
    expect(isDetachPayload(null)).toBe(false);
    expect(isDetachPayload('x')).toBe(false);
  });
  it('AC-T1.7 copy accepts text up to MAX_COPY (100KB) and rejects the rest', () => {
    expect(isCopyPayload({ text: 'hello' })).toBe(true);
    expect(isCopyPayload({ text: 'a'.repeat(MAX_COPY) })).toBe(true);
    expect(isCopyPayload({ text: 'a'.repeat(MAX_COPY + 1) })).toBe(false);
    expect(isCopyPayload({ text: '' })).toBe(false);
    expect(MAX_COPY).toBe(100 * 1024);
    expect(isCopyPayload({ text: 1 })).toBe(false);
    expect(isCopyPayload({ text: 'x', more: 1 })).toBe(false);
    for (const v of notPlain) expect(isCopyPayload(v)).toBe(false);
  });
});

describe('AC-T1 sender check', () => {
  it('AC-T1.8 accepts only the terminal view main frame on terminal.html', () => {
    const view = mkView();
    expect(isTerminalSender(mkEvent(view), view, URL_T)).toBe(true);
  });
  it('AC-T1.9 rejects the board webContents (different id)', () => {
    const view = mkView(7);
    expect(isTerminalSender(mkEvent(view, { sender: { id: 1 } }), view, URL_T)).toBe(false);
  });
  it('AC-T1.10 rejects other frames and null frames', () => {
    const view = mkView();
    expect(isTerminalSender(mkEvent(view, { senderFrame: { url: URL_T } }), view, URL_T)).toBe(
      false,
    );
    expect(isTerminalSender(mkEvent(view, { senderFrame: null }), view, URL_T)).toBe(false);
  });
  it('AC-T1.11 rejects other file URLs and a missing view', () => {
    const view = { webContents: { id: 7, mainFrame: { url: 'file:///app/build/index.html' } } };
    expect(isTerminalSender(mkEvent(view), view, URL_T)).toBe(false);
    expect(isTerminalSender(mkEvent(mkView()), null, URL_T)).toBe(false);
  });
});
