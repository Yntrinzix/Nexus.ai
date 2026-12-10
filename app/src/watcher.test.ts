import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWatcher, type ProcessProbes, type WatcherUpdate } from './watcher';

const NOW = 1_795_000_000_000;
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';

// Shape matches hooks/status.py output (ms timestamps).
const record = (sessionId: string, over: Record<string, unknown> = {}) => ({
  agent: 'cortex',
  sessionId,
  cwd: '/tmp/x',
  repo: 'nexus',
  branch: 'main',
  ticket: '',
  title: '',
  tty: '/dev/ttys004',
  termSessionId: 'w0t0p0:ABC',
  pid: 4242,
  started: NOW - 60_000,
  updated: NOW,
  state: 'thinking',
  waitingFor: '',
  ...over,
});

const lstartOf = (ms: number) => {
  const d = new Date(ms);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const p = (n: number) => String(n).padStart(2, '0');
  return `${days[d.getDay()]} ${months[d.getMonth()]} ${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${d.getFullYear()}`;
};

const esrch = () => Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' });

interface FakeOpts {
  alive?: boolean | 'eperm';
  attached?: boolean;
  lstart?: string;
  onPsTty?: () => Promise<void> | void;
}
const fakeProbes = ({ alive = false, attached = false, lstart = '', onPsTty }: FakeOpts = {}) => {
  const calls = { kill: [] as number[], psTty: [] as string[] };
  const probes: ProcessProbes = {
    kill: (pid) => {
      calls.kill.push(pid);
      if (alive === 'eperm') throw eperm();
      if (!alive) throw esrch();
    },
    psTty: async (tty) => {
      calls.psTty.push(tty);
      await onPsTty?.();
      return attached;
    },
    psLstart: async () => lstart,
  };
  return { probes, calls };
};

let root: string;
let dir: string;
let updates: WatcherUpdate[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nexus-watcher-'));
  dir = join(root, 'sessions');
  await mkdir(dir);
  updates = [];
});
afterEach(async () => {
  await chmod(dir, 0o755).catch(() => undefined);
  for (const f of await readdir(dir).catch(() => []))
    await chmod(join(dir, f), 0o644).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

type AfterReapRename = (reapingPath: string) => Promise<void> | void;
const make = (probes: ProcessProbes, reap = false, d = dir, afterReapRename?: AfterReapRename) =>
  createWatcher({
    dir: d,
    reap,
    probes,
    onUpdate: (u) => updates.push(u),
    hooks: { ...(afterReapRename ? { afterReapRename } : {}) },
  });

const put = (id: string, over: Record<string, unknown> = {}) =>
  writeFile(join(dir, `${id}.json`), JSON.stringify(record(id, over)));

const atomicPut = async (id: string, over: Record<string, unknown> = {}) => {
  const tmp = join(dir, `.${id}.tmp`);
  await writeFile(tmp, JSON.stringify(record(id, over)));
  await rename(tmp, join(dir, `${id}.json`));
};

const last = () => updates.at(-1);
const ids = () => last()?.records.map((r) => r.sessionId) ?? [];
const files = () => readdir(dir);

describe('watcher poll', () => {
  // Risk: lock/tmp/notes files show up as ghost rows.
  it('AC1: emits exactly the 2 valid records, ignoring dotfiles, .lock, .tmp, non-json', async () => {
    await put(A);
    await put(B);
    await writeFile(join(dir, `.${A}.lock`), '');
    await writeFile(join(dir, `.${A}.tmp`), '{"sessionId":');
    await writeFile(join(dir, 'notes.txt'), 'hi');
    await writeFile(join(dir, `.${B}.json`), JSON.stringify(record(B)));
    await writeFile(join(dir, `${A}.json.tmp`), JSON.stringify(record(A)));
    const w = make(fakeProbes().probes);
    await w.poll();
    expect(updates).toHaveLength(1);
    expect(ids()).toEqual([A, B]);
  });

  // Risk: hook changes are not reflected on the board.
  it('AC2: create, modify and delete each emit on the next poll', async () => {
    const w = make(fakeProbes().probes);
    await w.poll();
    expect(ids()).toEqual([]);

    await put(A);
    await w.poll();
    expect(ids()).toEqual([A]);

    await put(A, {
      state: 'needs-you',
      updated: NOW + 1000,
      waitingFor: 'approval',
    });
    await w.poll();
    expect(last()?.records[0]?.state).toBe('needs-you');

    await rm(join(dir, `${A}.json`));
    await w.poll();
    expect(ids()).toEqual([]);
    expect(updates).toHaveLength(4);
  });

  // Risk: renderer churn / notification re-fire on identical snapshots.
  it('AC2: no emit when nothing changed (including touched-but-identical content)', async () => {
    await put(A);
    const w = make(fakeProbes().probes);
    await w.poll();
    await w.poll();
    await utimes(join(dir, `${A}.json`), new Date(), new Date(Date.now() + 5000));
    await w.poll();
    await writeFile(join(dir, 'other.txt'), 'x');
    await w.poll();
    expect(updates).toHaveLength(1);
  });

  // Risk: a reader catches a half-written file and blanks/corrupts a row.
  it('AC3: 200 tmp+rename writes with interleaved truncated writes never emit a partial record; last emit = last good write', async () => {
    const w = make(fakeProbes().probes);
    let lastGood = 0;
    for (let i = 1; i <= 200; i++) {
      await atomicPut(A, { updated: NOW + i, title: `t${i}` });
      lastGood = i;
      await w.poll();
      if (i % 3 === 0) {
        const full = JSON.stringify(record(A, { updated: NOW + 10_000 + i, title: `bad${i}` }));
        await writeFile(
          join(dir, `${A}.json`),
          full.slice(0, Math.max(1, full.length - 7 - (i % 11))),
        );
        const mt = new Date(Date.now() + i * 1000);
        await utimes(join(dir, `${A}.json`), mt, mt);
        await w.poll();
      }
    }
    for (const u of updates) {
      for (const r of u.records) {
        expect(r.sessionId).toBe(A);
        expect(r.title.startsWith('t')).toBe(true);
        expect(r.cwd).toBe('/tmp/x');
      }
    }
    expect(last()?.records).toHaveLength(1);
    expect(last()?.records[0]?.title).toBe(`t${lastGood}`);
    expect(last()?.records[0]?.updated).toBe(NOW + lastGood);
  });

  // Risk: a hand-edited broken file drops a live row.
  it('AC3: invalid JSON keeps the last good row, then the row updates once valid again', async () => {
    await put(A, { title: 'good' });
    const w = make(fakeProbes().probes);
    await w.poll();
    await writeFile(join(dir, `${A}.json`), '{ not json');
    await w.poll();
    expect(last()?.records[0]?.title).toBe('good');
    await put(A, { title: 'again', updated: NOW + 5 });
    await w.poll();
    expect(last()?.records[0]?.title).toBe('again');
  });

  // Risk: an initially-invalid file or mismatched id produces a row.
  it('AC3: never-valid file and sessionId/filename mismatch produce no row', async () => {
    await writeFile(join(dir, `${A}.json`), '{"sessionId":');
    await writeFile(join(dir, `${B}.json`), JSON.stringify(record(A)));
    const w = make(fakeProbes().probes);
    await w.poll();
    expect(ids()).toEqual([]);
  });

  // Risk: app crashes or never recovers when sessions/ doesn't exist yet.
  it('AC4: missing sessions dir emits empty, then recovers when created', async () => {
    const missing = join(root, 'later', 'sessions');
    const w = make(fakeProbes().probes, false, missing);
    await w.poll();
    expect(updates).toHaveLength(1);
    expect(ids()).toEqual([]);
    await mkdir(missing, { recursive: true });
    await writeFile(join(missing, `${A}.json`), JSON.stringify(record(A)));
    await w.poll();
    expect(ids()).toEqual([A]);
  });
});

describe('watcher sweep', () => {
  // Risk: gone flag requires REAP=1, so stale rows still count as needs-you.
  it('AC10/NEW-1: pid dead + tty detached → gone with reap=false, nothing deleted', async () => {
    await put(A);
    await writeFile(join(dir, `.${A}.lock`), '');
    const w = make(fakeProbes().probes, false);
    await w.poll();
    await w.sweep();
    expect(last()?.goneIds.has(A)).toBe(true);
    expect(ids()).toEqual([A]);
    expect((await files()).sort()).toEqual([`.${A}.lock`, `${A}.json`].sort());
  });

  // Risk: one condition alone wrongly kills a live session.
  it.each([
    ['pid alive', { alive: true, attached: false }],
    ['pid alive (EPERM)', { alive: 'eperm' as const, attached: false }],
    ['tty attached', { alive: false, attached: true }],
  ])('AC10: %s alone → not gone, kept with reap=true', async (_n, opts) => {
    await put(A);
    const w = make(fakeProbes(opts).probes, true);
    await w.poll();
    await w.sweep();
    expect(last()?.goneIds.has(A)).toBe(false);
    expect(await files()).toContain(`${A}.json`);
  });

  // Risk: records with unknown liveness get deleted (DA1).
  it.each([
    ['pid missing', { pid: undefined }],
    ['pid 1', { pid: 1 }],
    ['pid 0', { pid: 0 }],
    ['pid negative', { pid: -5 }],
    ['tty empty', { tty: '' }],
    ['tty invalid', { tty: '/dev/console' }],
  ])('AC10: %s → never gone, never deleted', async (_n, over) => {
    await put(A, over);
    const { probes } = fakeProbes();
    const w = make(probes, true);
    await w.poll();
    await w.sweep();
    expect(last()?.goneIds.has(A)).toBe(false);
    expect(await files()).toContain(`${A}.json`);
  });

  // QA-005: owned records have no tty, so the tty probe can never see them die.
  it('QA-005: an owned record (tty empty) with a dead pid is gone', async () => {
    await put(A, { tty: '', nexusSession: 'nx-0123abcd' });
    const { probes } = fakeProbes({ alive: false });
    const w = make(probes, false);
    await w.poll();
    await w.sweep();
    expect(last()?.goneIds.has(A)).toBe(true);
  });
  it('QA-005: an owned record with a live pid is not gone', async () => {
    await put(A, { tty: '', nexusSession: 'nx-0123abcd', started: 0 });
    const { probes } = fakeProbes({ alive: true });
    const w = make(probes, false);
    await w.poll();
    await w.sweep();
    expect(last()?.goneIds.has(A)).toBe(false);
  });

  // Risk: reaping removes locks or other files (AC11).
  it('AC10/AC11: reap=true deletes only <id>.json; lock and every other file survive', async () => {
    await put(A);
    await put(B);
    const others = [`.${A}.lock`, `.${A}.tmp`, 'notes.txt', `.${B}.lock`];
    for (const f of others) await writeFile(join(dir, f), '');
    const { probes } = fakeProbes({
      attached: false,
    });
    // B is alive.
    probes.kill = (pid) => {
      if (pid !== 9999) throw esrch();
    };
    await put(B, { pid: 9999 });
    const w = make(probes, true);
    await w.poll();
    await w.sweep();
    expect((await files()).sort()).toEqual([...others, `${B}.json`].sort());
    expect(ids()).toEqual([B]);
  });

  // Risk: race deletes a session the hook just revived (DA2).
  it('AC11: updated changes between liveness check and delete → file kept', async () => {
    await put(A);
    const { probes } = fakeProbes({
      onPsTty: () => put(A, { updated: NOW + 1, state: 'needs-you' }),
    });
    const w = make(probes, true);
    await w.poll();
    await w.sweep();
    expect(await files()).toContain(`${A}.json`);
  });

  // Risk: probe failure is read as "detached" and deletes a live session.
  it('AC10: psTty throwing → treated attached: not deleted, not gone, other records still swept', async () => {
    await put(A);
    await put(B, { tty: '/dev/ttys009' });
    const probes: ProcessProbes = {
      kill: () => {
        throw esrch();
      },
      psTty: async (tty) => {
        if (tty === 'ttys004') throw new Error('timeout');
        return false;
      },
      psLstart: async () => '',
    };
    const w = make(probes, true);
    await w.poll();
    await expect(w.sweep()).resolves.toBeUndefined();
    expect(await files()).toContain(`${A}.json`);
    expect(last()?.goneIds.has(A) ?? false).toBe(false);
    expect(await files()).not.toContain(`${B}.json`);
  });

  // Risk: lstart probe failure deletes a live session.
  it('NEW-5: psLstart throwing → never deletes', async () => {
    await put(A);
    const probes: ProcessProbes = {
      kill: () => undefined,
      psTty: async () => false,
      psLstart: async () => {
        throw new Error('ps failed');
      },
    };
    const w = make(probes, true);
    await w.poll();
    await w.sweep().catch(() => undefined);
    expect(await files()).toContain(`${A}.json`);
  });

  // Risk: a reused pid keeps a dead session alive forever.
  it('NEW-5: pid alive but lstart > started + 1s → treated dead (reused)', async () => {
    const started = NOW - 60_000;
    await put(A, { started });
    const w = make(fakeProbes({ alive: true, lstart: lstartOf(started + 120_000) }).probes, false);
    await w.poll();
    await w.sweep();
    expect(last()?.goneIds.has(A)).toBe(true);
  });

  // Risk: 1 s slack missing → normal sessions look reused.
  it('NEW-5: lstart within 1s of started, or unparseable → alive', async () => {
    const started = Math.floor((NOW - 60_000) / 1000) * 1000;
    await put(A, { started });
    await put(B, { started });
    const probes: ProcessProbes = {
      kill: () => undefined,
      psTty: async () => false,
      psLstart: async (pid) => (pid === 4242 ? lstartOf(started) : 'garbage'),
    };
    await put(B, { started, pid: 5555 });
    const w = make(probes, true);
    await w.poll();
    await w.sweep();
    expect(last()?.goneIds.size).toBe(0);
    expect((await files()).length).toBe(2);
  });

  // Risk: a revived session stays stuck in "process gone".
  it('NEW-1: gone clears when the record is updated again', async () => {
    await put(A);
    const w = make(fakeProbes().probes, false);
    await w.poll();
    await w.sweep();
    expect(last()?.goneIds.has(A)).toBe(true);
    await put(A, { updated: NOW + 10_000, state: 'thinking', title: 'back' });
    await w.poll();
    expect(last()?.goneIds.has(A)).toBe(false);
  });

  // Risk: repeated sweeps spam identical updates.
  it('AC2: repeated sweep with no change does not emit', async () => {
    await put(A);
    const w = make(fakeProbes().probes, false);
    await w.poll();
    await w.sweep();
    const n = updates.length;
    await w.sweep();
    await w.poll();
    expect(updates).toHaveLength(n);
  });

  // Risk: one unreadable record aborts the sweep, leaving other dead sessions un-flagged.
  it('QA-T3-001 / AC10: reap failure on one record → later records still swept and emitted; failing record kept, not gone', async () => {
    await put(A);
    await put(B, { tty: '/dev/ttys009' });
    const w = make(fakeProbes().probes, true);
    await w.poll();
    await chmod(join(dir, `${A}.json`), 0o000);
    await w.sweep();
    expect(last()?.goneIds.has(A)).toBe(false);
    expect(await files()).not.toContain(`${B}.json`);
    expect(ids()).toEqual([A]);
    // Kept means the session file is still where the hook and the poll expect it.
    await w.poll();
    expect(await files()).toContain(`${A}.json`);
    expect(ids()).toContain(A);
  });

  // Risk: the reap restores a stale snapshot over the hook's fresh write.
  it('QA-T3-002 / AC11: updated changes before the re-read → <id>.json restored with the newer content, no leftovers, lock untouched', async () => {
    await put(A);
    const lock = join(dir, `.${A}.lock`);
    await writeFile(lock, 'held');
    const lockBefore = await stat(lock);
    const { probes } = fakeProbes({
      onPsTty: () => put(A, { updated: NOW + 1, state: 'needs-you' }),
    });
    const w = make(probes, true);
    await w.poll();
    await w.sweep();
    const restored = JSON.parse(await readFile(join(dir, `${A}.json`), 'utf8'));
    expect(restored.updated).toBe(NOW + 1);
    expect(restored.state).toBe('needs-you');
    expect((await files()).sort()).toEqual([`.${A}.lock`, `${A}.json`].sort());
    const lockAfter = await stat(lock);
    expect(await readFile(lock, 'utf8')).toBe('held');
    expect([lockAfter.ino, lockAfter.mtimeMs]).toEqual([lockBefore.ino, lockBefore.mtimeMs]);
  });

  // Risk: the restore clobbers (or drops) a brand-new hook write made while the reaping copy exists.
  it('QA-T3-002 / AC11: new <id>.json appears while the reaping copy exists → newer file kept, reaping copy removed', async () => {
    await put(A);
    await writeFile(join(dir, `.${A}.lock`), 'held');
    const w = make(fakeProbes().probes, true, dir, async (reaping) => {
      // Stale snapshot in the reaping copy forces the restore path; the hook then writes a fresh file.
      await writeFile(reaping, JSON.stringify(record(A, { updated: NOW - 1 })));
      await atomicPut(A, { updated: NOW + 2, title: 'newer' });
    });
    await w.poll();
    await w.sweep();
    const kept = JSON.parse(await readFile(join(dir, `${A}.json`), 'utf8'));
    expect(kept.updated).toBe(NOW + 2);
    expect(kept.title).toBe('newer');
    expect((await files()).sort()).toEqual([`.${A}.lock`, `${A}.json`].sort());
    expect(await readFile(join(dir, `.${A}.lock`), 'utf8')).toBe('held');
  });

  // Risk: a failed restore deletes the only copy of a live session, or throws out of the sweep.
  it('QA-T3-001 / AC10/AC11: restore link fails → .reaping copy left on disk, sweep resolves, other records still emitted', async () => {
    await put(A);
    await put(B, { pid: 9999, tty: '/dev/ttys009' });
    const { probes } = fakeProbes();
    probes.kill = (pid) => {
      if (pid !== 9999) throw esrch();
    };
    const w = make(probes, true, dir, async (reaping) => {
      await writeFile(reaping, JSON.stringify(record(A, { updated: NOW - 1 })));
      await chmod(dir, 0o555);
    });
    await w.poll();
    await expect(w.sweep()).resolves.toBeUndefined();
    await chmod(dir, 0o755);
    const left = (await files()).filter((f) => f.endsWith('.reaping'));
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(new RegExp(`^\\.${A}\\.[0-9a-f-]{36}\\.reaping$`));
    expect(await files()).not.toContain(`${A}.json`);
    expect(last()?.records.map((r) => r.sessionId)).toContain(B);
    expect(last()?.goneIds.has(A)).toBe(false);
  });

  // Risk: a stranded reaping copy is never recovered, so the session silently vanishes from the board.
  it('QA-T3-002 / AC11: stranded .reaping with no <id>.json → next poll restores it, leftover gone, row emitted', async () => {
    const stranded = `.${A}.12345678-1234-4123-8123-123456789abc.reaping`;
    const content = JSON.stringify(record(A, { title: 'stranded' }));
    await writeFile(join(dir, stranded), content);
    const w = make(fakeProbes().probes);
    await w.poll();
    expect(await readFile(join(dir, `${A}.json`), 'utf8')).toBe(content);
    expect(await files()).toEqual([`${A}.json`]);
    expect(ids()).toEqual([A]);
  });

  // Risk: recovery clobbers a newer hook write with the stale stranded copy.
  it('QA-T3-002 / AC11: stranded .reaping when a newer <id>.json exists → newer kept, leftover removed', async () => {
    const stranded = `.${A}.12345678-1234-4123-8123-123456789abc.reaping`;
    await writeFile(join(dir, stranded), JSON.stringify(record(A, { updated: NOW - 1 })));
    await put(A, { updated: NOW + 5, title: 'newer' });
    const w = make(fakeProbes().probes);
    await w.poll();
    expect(JSON.parse(await readFile(join(dir, `${A}.json`), 'utf8')).title).toBe('newer');
    expect(await files()).toEqual([`${A}.json`]);
    expect(last()?.records[0]?.title).toBe('newer');
  });

  // Risk: a normal reap strands `.reaping` dotfiles that pile up forever.
  it('QA-T3-002 / AC11: successful reap leaves no .reaping files and keeps the lock', async () => {
    await put(A);
    await writeFile(join(dir, `.${A}.lock`), 'held');
    const w = make(fakeProbes().probes, true);
    await w.poll();
    await w.sweep();
    expect(await files()).toEqual([`.${A}.lock`]);
  });

  // Risk: anything but a plain ttysNNN is passed to ps (argument injection / wrong lookup) or reaped.
  it.each([['-x'], ['/dev/console'], ['/dev/-t'], ['ttys'], ['ttys12345'], ['/dev/ttys004 ']])(
    'QA-T3-004 / AC10: tty %j → psTty never called, treated attached',
    async (tty) => {
      await put(A, { tty });
      const { probes, calls } = fakeProbes();
      const w = make(probes, true);
      await w.poll();
      await w.sweep();
      expect(calls.psTty).toEqual([]);
      expect(last()?.goneIds.has(A)).toBe(false);
      expect(await files()).toContain(`${A}.json`);
    },
  );
});

describe('watcher change detection', () => {
  // Risk: an atomic hook write with same size and mtime is missed, so the row goes stale.
  it('QA-T3-003 / AC2: same size + forced same mtime but new inode → update detected', async () => {
    await put(A, { title: 'aaaa' });
    const path = join(dir, `${A}.json`);
    const pinned = new Date(NOW);
    await utimes(path, pinned, pinned);
    const before = await stat(path);
    const w = make(fakeProbes().probes);
    await w.poll();
    const tmp = join(dir, `.${A}.tmp`);
    await writeFile(tmp, JSON.stringify(record(A, { title: 'bbbb' })));
    await utimes(tmp, pinned, pinned);
    await rename(tmp, path);
    const after = await stat(path);
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
    expect(after.ino).not.toBe(before.ino);
    await w.poll();
    expect(last()?.records[0]?.title).toBe('bbbb');
  });
});
