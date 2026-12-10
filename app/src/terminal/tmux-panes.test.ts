import { describe, expect, it } from 'vitest';
import { listPanesArgv, newSessionArgv, parsePanes } from './tmux';

const SOCK = '/s/default.sock';

describe('pane mapping', () => {
  it('lists every session pane through the private socket', () => {
    const argv = listPanesArgv(SOCK);
    expect(argv.slice(0, 4)).toEqual(['-f', '/dev/null', '-S', SOCK]);
    expect(argv).toEqual(
      expect.arrayContaining(['list-panes', '-a', '-F', '#{session_name} #{pane_pid} #{pane_tty}']),
    );
  });
  it('maps nx sessions to pid and tty, first pane wins', () => {
    const out =
      'nx-aaaaaaaa 100 /dev/ttys004\nnx-aaaaaaaa 101 /dev/ttys005\nnx-bbbbbbbb 200 /dev/ttys006\n';
    expect(parsePanes(out)).toEqual(
      new Map([
        ['nx-aaaaaaaa', { pid: 100, tty: '/dev/ttys004' }],
        ['nx-bbbbbbbb', { pid: 200, tty: '/dev/ttys006' }],
      ]),
    );
  });
  it('ignores foreign sessions and malformed lines', () => {
    const out =
      'mine 1 /dev/ttys001\nnx-aaaaaaaa x /dev/ttys002\nnx-bbbbbbbb 5 /tmp/evil\n\nnx-cccccccc 7\n';
    expect(parsePanes(out).size).toBe(0);
  });
});

describe('new-session identity', () => {
  it('sets NEXUS_OWNED and NEXUS_SESSION on the session itself', () => {
    const argv = newSessionArgv({
      socket: SOCK,
      session: 'nx-0123abcd',
      cwd: '/r',
      command: 'cortex',
    });
    expect(argv.join(' ')).toContain('-e NEXUS_OWNED=1 -e NEXUS_SESSION=nx-0123abcd');
  });
});
