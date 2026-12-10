import { describe, expect, it, vi } from 'vitest';
import { classifyPaste, createPtySession, type PtyLike } from './pty-session';

const setup = () => {
  const pty: PtyLike = {
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
  };
  const factory = vi.fn(() => pty);
  const session = createPtySession({
    factory,
    file: '/opt/homebrew/bin/tmux',
    args: ['attach'],
    env: { HOME: '/h' },
    cwd: '/h',
    cols: 80,
    rows: 24,
  });
  return { pty, factory, session };
};

describe('AC-T6 pty-session', () => {
  it('AC-T6.1 spawns through the injected factory with given argv/env', () => {
    const { factory } = setup();
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ file: '/opt/homebrew/bin/tmux', args: ['attach'], cols: 80 }),
    );
  });
  it('AC-T6.2 Ctrl+C is written unmodified', () => {
    const { pty, session } = setup();
    session.write('\x03');
    expect(pty.write).toHaveBeenCalledWith('\x03');
  });
  it('AC-T6.3 valid resize reaches the pty, invalid does not', () => {
    const { pty, session } = setup();
    session.resize(120, 40);
    expect(pty.resize).toHaveBeenCalledWith(120, 40);
    vi.mocked(pty.resize).mockClear();
    for (const [c, r] of [
      [9, 24],
      [80, 1],
      [501, 24],
      [80.5, 24],
      [Number.NaN, 24],
      ['80', '24'],
      [-1, -1],
    ])
      session.resize(c, r);
    expect(pty.resize).not.toHaveBeenCalled();
  });
  it('AC-T6.4 oversize or non-string input is not written', () => {
    const { pty, session } = setup();
    session.write('a'.repeat(64 * 1024 + 1));
    session.write(42);
    expect(pty.write).not.toHaveBeenCalled();
  });
  it('AC-T6.5 hidden pauses output, visible resumes it', () => {
    const { pty, session } = setup();
    session.setVisible(false);
    expect(pty.pause).toHaveBeenCalledTimes(1);
    session.setVisible(true);
    expect(pty.resume).toHaveBeenCalledTimes(1);
  });
  it('AC-T6.6 detach kills only the attach pty', () => {
    const { pty, session } = setup();
    session.detach();
    expect(pty.kill).toHaveBeenCalledTimes(1);
  });
});

describe('AC-T6 paste helper', () => {
  it('AC-T6.7 single line is allowed', () => {
    expect(classifyPaste('ls -la')).toEqual({ action: 'allow', text: 'ls -la' });
  });
  it('AC-T6.8 any newline needs main-process confirmation', () => {
    for (const t of ['a\nb', 'a\r\nb', 'a\rb', 'echo x\n'])
      expect(classifyPaste(t).action).toBe('confirm');
  });
  it('AC-T6.9 bracketed paste markers are stripped', () => {
    expect(classifyPaste('\x1b[200~ls\x1b[201~')).toEqual({ action: 'allow', text: 'ls' });
    const evil = classifyPaste('\x1b[201~evil\nx');
    expect(evil.text).not.toContain('\x1b[201~');
    expect(evil.action).toBe('confirm');
  });
});

describe('SEC-1 paste controls', () => {
  it('nested marker that rebuilds itself is stripped to nothing and needs confirm', () => {
    const d = classifyPaste('\x1b[20\x1b[201~1~evil');
    expect(d.text).toBe('evil');
    expect(d.action).toBe('confirm');
  });
  it('strips ESC and C0 controls other than tab/newline/CR, and confirms', () => {
    const d = classifyPaste('a\x1b]0;title\x07b\x00c\x7fd');
    const bad = [...d.text].filter((ch) => {
      const c = ch.charCodeAt(0);
      return c === 127 || (c < 32 && c !== 9 && c !== 10 && c !== 13);
    });
    expect(bad).toEqual([]);
    expect(d.text).toBe('a]0;titlebcd');
    expect(d.action).toBe('confirm');
  });
  it('strips C1 controls (8-bit CSI) too', () => {
    const d = classifyPaste('x\u009b31my');
    expect(d.text).toBe('x31my');
    expect(d.action).toBe('confirm');
  });
  it('keeps tab, and a lone control-free tab line is still allowed', () => {
    expect(classifyPaste('a\tb')).toEqual({ action: 'allow', text: 'a\tb' });
  });
  it('a result never contains an ESC, whatever the input', () => {
    for (const t of ['\x1b', '\x1b\x1b[201~', '\x1b[2\x1b[200~00~', '[20\x1b[200~1~']) {
      expect(classifyPaste(t).text).not.toContain('\x1b');
      expect(classifyPaste(t).text).not.toContain('\x1b[201~');
    }
  });
});
