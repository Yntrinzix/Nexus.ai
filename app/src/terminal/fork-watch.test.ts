import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startForkWatch } from './fork-watch';
import type { OwnedLaunchRequest } from './owned-launch';

const PARENT = 'c1a0f77c-3d41-420e-8dfa-ee39197d8efc';
const homes: string[] = [];
const stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(check()).toBe(true);
};

describe('startForkWatch on a real folder', () => {
  it('AC1/AC6/AC7: leaves a private marker, launches a private request once, writes a private result', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'nexus-fork-'));
    homes.push(home);
    const work = mkdtempSync(path.join(tmpdir(), 'nexus-work-'));
    homes.push(work);
    const started: OwnedLaunchRequest[] = [];
    stops.push(
      startForkWatch({
        home,
        uid: process.getuid?.() ?? -1,
        record: () => ({ sessionId: PARENT, agent: 'copilot', cwd: work, title: 'T' }),
        startOwnedWith: async (req) => {
          started.push(req);
          return 'opened';
        },
        log: vi.fn(),
      }),
    );
    const dir = path.join(home, 'requests');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(path.join(dir, '.app'), 'utf8')).toBe(String(process.pid));

    const id = 'abcdef0123456789';
    const tmp = path.join(dir, `${id}.tmp`);
    writeFileSync(
      tmp,
      JSON.stringify({
        v: 1,
        id,
        kind: 'branch',
        agent: 'copilot',
        parent: PARENT,
        number: 1,
        worktree: false,
        cwd: work,
      }),
      { mode: 0o600 },
    );
    const { renameSync } = await import('node:fs');
    renameSync(tmp, path.join(dir, `${id}.json`));

    const result = path.join(dir, `${id}.result`);
    await until(() => existsSync(result));
    expect(JSON.parse(readFileSync(result, 'utf8'))).toEqual({ status: 'opened' });
    expect(statSync(result).mode & 0o777).toBe(0o600);
    expect(started).toHaveLength(1);
    expect(existsSync(path.join(dir, `${id}.json`))).toBe(false);
  });

  it('AC6: the marker goes away on stop', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'nexus-fork-'));
    homes.push(home);
    const stop = startForkWatch({
      home,
      uid: process.getuid?.() ?? -1,
      record: () => undefined,
      startOwnedWith: async () => 'unavailable',
      log: vi.fn(),
    });
    stop();
    expect(existsSync(path.join(home, 'requests', '.app'))).toBe(false);
  });

  it('AC1/AC9: the real nexus-fork request is accepted by the real watcher and answered tmux', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'nexus-fork-'));
    homes.push(home);
    const work = mkdtempSync(path.join(tmpdir(), 'nexus-work-'));
    homes.push(work);
    const started: OwnedLaunchRequest[] = [];
    stops.push(
      startForkWatch({
        home,
        uid: process.getuid?.() ?? -1,
        record: () => ({ sessionId: PARENT, agent: 'copilot', cwd: work, title: 'T' }),
        startOwnedWith: async (req) => {
          started.push(req);
          return 'opened';
        },
        log: vi.fn(),
      }),
    );
    const script = new URL('../../../bin/nexus-fork', import.meta.url).pathname;
    const code = [
      'import importlib.machinery as m, importlib.util as u, sys',
      `l = m.SourceFileLoader("f", ${JSON.stringify(script)}); s = u.spec_from_loader("f", l); f = u.module_from_spec(s); l.exec_module(f)`,
      `print(f.app_alive(), f.submit_request(f.request_body("branch", "copilot", ${JSON.stringify(PARENT)}, 3, False, ${JSON.stringify(work)})))`,
    ].join('\n');
    const out = await new Promise<string>((resolve, reject) =>
      execFile(
        'python3',
        ['-c', code],
        { env: { ...process.env, NEXUS_HOME: home } },
        (e, stdout) => (e ? reject(e) : resolve(stdout.trim())),
      ),
    );
    expect(out).toBe('True tmux');
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ kind: 'branch', env: { NEXUS_LINK_KIND: 'branch' } });
  });

  it('AC7: old orphan result, tmp and claimed files are swept, fresh ones are kept', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'nexus-fork-'));
    homes.push(home);
    const dir = path.join(home, 'requests');
    mkdirSync(dir, { mode: 0o700 });
    const old = new Date(Date.now() - 10 * 60_000);
    for (const name of ['aaaaaaaa.result', 'bbbbbbbb.tmp', 'cccccccc.claimed']) {
      writeFileSync(path.join(dir, name), '{}', { mode: 0o600 });
      utimesSync(path.join(dir, name), old, old);
    }
    writeFileSync(path.join(dir, 'dddddddd.result'), '{}', { mode: 0o600 });
    stops.push(
      startForkWatch({
        home,
        uid: process.getuid?.() ?? -1,
        record: () => undefined,
        startOwnedWith: async () => 'unavailable',
        log: vi.fn(),
      }),
    );
    await until(() => !existsSync(path.join(dir, 'aaaaaaaa.result')));
    expect(existsSync(path.join(dir, 'bbbbbbbb.tmp'))).toBe(false);
    expect(existsSync(path.join(dir, 'cccccccc.claimed'))).toBe(false);
    expect(existsSync(path.join(dir, 'dddddddd.result'))).toBe(true);
  });
});
