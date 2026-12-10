import { describe, expect, it } from 'vitest';
import { classifyOwned, panesKey, parsePanes, parseProcessParents, routeTarget } from './owned';
import { parseRecord } from './record';

const panes = parsePanes(
  ['nx-0123abcd 500 /dev/ttys010', 'nx-89abcdef 600 /dev/ttys011'].join('\n'),
);
const ppids = new Map([
  [700, 500],
  [800, 700],
  [900, 1],
]);

describe('AC-O6 parsePanes', () => {
  it('parses name, pane pid and tty', () => {
    expect(panes.get('nx-0123abcd')).toEqual([{ panePid: 500, paneTty: '/dev/ttys010' }]);
    expect(panes.size).toBe(2);
  });

  it('rejects malformed lines and hostile names', () => {
    const out = parsePanes(
      [
        '',
        'garbage',
        'nx-0123abcd',
        'nx-0123abcd abc /dev/ttys001',
        'nx-0123abcd 0 /dev/ttys001',
        'nx-0123abcd -5 /dev/ttys001',
        'nx-0123abcd 12 /etc/passwd',
        'nx-0123ABCD 12 /dev/ttys001',
        'main 12 /dev/ttys001',
        '$(touch x) 12 /dev/ttys001',
        'nx-0123abcd;ls 12 /dev/ttys001',
        'nx-11112222 12 /dev/ttys001',
      ].join('\n'),
    );
    expect([...out.keys()]).toEqual(['nx-11112222']);
  });

  it('ignores extra columns and tolerates CRLF', () => {
    const out = parsePanes('nx-0123abcd 12 /dev/ttys001 extra cols\r\n');
    expect(out.get('nx-0123abcd')).toEqual([{ panePid: 12, paneTty: '/dev/ttys001' }]);
  });
});

describe('AC-O7 classifyOwned', () => {
  it('owns a descendant of the pane pid', () => {
    expect(classifyOwned({ pid: 800, tty: '' }, panes, ppids)).toBe('nx-0123abcd');
  });

  it('owns the pane pid itself', () => {
    expect(classifyOwned({ pid: 600, tty: '' }, panes, ppids)).toBe('nx-89abcdef');
  });

  it('owns by pane tty', () => {
    expect(classifyOwned({ tty: '/dev/ttys011' }, panes, ppids)).toBe('nx-89abcdef');
  });

  it('owns by hook env alone when the mapping is empty', () => {
    expect(classifyOwned({ tty: '', nexusSession: 'nx-0123abcd' }, new Map(), new Map())).toBe(
      'nx-0123abcd',
    );
  });

  it('prefers the mapping over a conflicting env claim', () => {
    expect(classifyOwned({ pid: 800, tty: '', nexusSession: 'nx-89abcdef' }, panes, ppids)).toBe(
      'nx-0123abcd',
    );
  });

  it('leaves an unrelated record unowned', () => {
    expect(classifyOwned({ pid: 900, tty: '/dev/ttys001' }, panes, ppids)).toBeUndefined();
    expect(classifyOwned({ tty: '' }, panes, ppids)).toBeUndefined();
  });

  it('survives a parent cycle', () => {
    const cyclic = new Map([
      [10, 11],
      [11, 10],
    ]);
    expect(classifyOwned({ pid: 10, tty: '' }, panes, cyclic)).toBeUndefined();
  });

  it('ignores an invalid env claim', () => {
    expect(
      classifyOwned({ tty: '', nexusSession: 'nx-zz' } as never, new Map(), new Map()),
    ).toBeUndefined();
  });
});

describe('AC-O8 routeTarget', () => {
  it('routes owned records to the owned session', () => {
    expect(routeTarget({ tty: '/dev/ttys004' }, 'nx-0123abcd')).toEqual({
      kind: 'owned',
      session: 'nx-0123abcd',
    });
  });

  it('routes unowned records to their terminal tab', () => {
    expect(routeTarget({ tty: '/dev/ttys004' }, undefined)).toEqual({
      kind: 'terminal-tab',
      tty: '/dev/ttys004',
    });
  });

  it('never returns terminal-tab for a record carrying nexusSession', () => {
    const target = routeTarget({ tty: '/dev/ttys004', nexusSession: 'nx-0123abcd' }, undefined);
    expect(target).toEqual({ kind: 'owned', session: 'nx-0123abcd' });
  });
});

describe('AC-O9 parseRecord nexusSession', () => {
  const base = {
    sessionId: 's1',
    state: 'idle',
    tty: '/dev/ttys004',
  };
  const parse = (nexusSession: unknown) =>
    parseRecord('s1.json', JSON.stringify({ ...base, nexusSession }));

  it('keeps a valid name', () => {
    expect(parse('nx-0123abcd')?.nexusSession).toBe('nx-0123abcd');
  });

  it.each([
    '',
    'nx-123',
    'nx-0123ABCD',
    'nx-0123abcd\n',
    '<img src=x onerror=alert(1)>',
    "nx-0123abcd'; drop",
    ['nx-0123abcd'],
    { a: 1 },
    42,
    null,
  ])('drops %j', (bad) => {
    expect(parse(bad)).not.toBeNull();
    expect(parse(bad)).not.toHaveProperty('nexusSession');
  });
});

describe('QA-008 every pane of a session counts', () => {
  const multi = parsePanes(
    ['nx-0123abcd 500 /dev/ttys010', 'nx-0123abcd 510 /dev/ttys012'].join('\n'),
  );
  it('keeps all panes per session', () => {
    expect(multi.get('nx-0123abcd')).toEqual([
      { panePid: 500, paneTty: '/dev/ttys010' },
      { panePid: 510, paneTty: '/dev/ttys012' },
    ]);
  });
  it('owns a descendant of the second pane', () => {
    const tree = new Map([[820, 510]]);
    expect(classifyOwned({ pid: 820, tty: '' }, multi, tree)).toBe('nx-0123abcd');
  });
  it('owns by the second pane tty', () => {
    expect(classifyOwned({ tty: '/dev/ttys012' }, multi, new Map())).toBe('nx-0123abcd');
  });
});

describe('QA-004 parseProcessParents', () => {
  it('parses `ps -axo pid=,ppid=` output and drops junk', () => {
    const out = '  1     0\n 500     1\n 700   500\nbad line\n 12 x\n';
    expect(parseProcessParents(out)).toEqual(
      new Map([
        [1, 0],
        [500, 1],
        [700, 500],
      ]),
    );
  });
});

describe('QA-013 panesKey', () => {
  it('is stable for equal mappings and differs when a pane changes', () => {
    const a = parsePanes('nx-0123abcd 500 /dev/ttys010');
    const same = parsePanes('nx-0123abcd 500 /dev/ttys010');
    const moved = parsePanes('nx-0123abcd 501 /dev/ttys010');
    expect(panesKey(a)).toBe(panesKey(same));
    expect(panesKey(a)).not.toBe(panesKey(moved));
  });
});
