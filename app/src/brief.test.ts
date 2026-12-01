import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEF_LABEL,
  clearDeferral,
  createBriefWatcher,
  type Launchctl,
  readBrief,
  runNow,
  setDeferral,
  setProvider,
} from './brief';

const dirs: string[] = [];
const aiHome = async (files: Record<string, string> = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'nexus-brief-'));
  dirs.push(home);
  await mkdir(join(home, 'Briefs'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(home, 'Briefs', name), text);
  return home;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// 2026-12-01 is a Tuesday.
const TUESDAY_9AM = new Date(2026, 11, 1, 9, 0);

describe('readBrief', () => {
  it("AC15: reads today's brief, its facts and the configured provider", async () => {
    const home = await aiHome({
      '2026-11-30.md': '# old\n\n_Facts only (no AI summary)_',
      '2026-12-01.md': '# today\n\nSources: git ✓\n\n_Summarised by copilot_',
      '2026-12-01.facts.json': JSON.stringify({
        generated_at: '2026-12-01T07:00:00Z',
        sources: [],
      }),
      'config.json': '{"provider":"copilot"}',
    });
    const push = await readBrief(home, TUESDAY_9AM);
    expect(push.state).toBe('fresh');
    expect(push.provider).toBe('copilot');
    expect(push.brief?.body).toBe('# today');
    expect(push.brief?.provider).toBe('copilot');
    expect(push.brief?.generatedAt).toBe(Date.parse('2026-12-01T07:00:00Z'));
  });

  it('AC16: an earlier brief on a weekday after 08:45 is missing', async () => {
    const home = await aiHome({ '2026-11-30.md': '# old' });
    const push = await readBrief(home, TUESDAY_9AM);
    expect(push.state).toBe('missing');
    expect(push.brief?.date).toBe('2026-11-30');
    expect(push.brief?.generatedAt).toBeGreaterThan(0);
  });

  it('AC19: a missing AI home never throws', async () => {
    expect(await readBrief('/nonexistent/nexus-brief', TUESDAY_9AM)).toEqual({
      brief: null,
      state: 'missing',
      provider: null,
    });
  });

  it('AC19: empty md and malformed facts still read', async () => {
    const home = await aiHome({ '2026-12-01.md': '', '2026-12-01.facts.json': '{nope' });
    const push = await readBrief(home, TUESDAY_9AM);
    expect(push.brief?.body).toBe('');
    expect(push.brief?.sources).toEqual([]);
  });
});

describe('setProvider', () => {
  it('AC18: writes provider and keeps every other key', async () => {
    const home = await aiHome({
      'config.json': JSON.stringify({ provider: 'cortex', fallback: ['copilot'], jira: { x: 1 } }),
    });
    expect(await setProvider(home, 'none')).toBe('saved');
    const saved = JSON.parse(readFileSync(join(home, 'Briefs', 'config.json'), 'utf8'));
    expect(saved).toEqual({ provider: 'none', fallback: ['copilot'], jira: { x: 1 } });
    expect(readdirSync(join(home, 'Briefs'))).toEqual(['config.json']);
  });

  it('AC18: creates the config (and Briefs dir) when missing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'nexus-brief-'));
    dirs.push(home);
    expect(await setProvider(home, 'copilot')).toBe('saved');
    expect(JSON.parse(readFileSync(join(home, 'Briefs', 'config.json'), 'utf8'))).toEqual({
      provider: 'copilot',
    });
  });

  it.each(['openai', '', '../x', 1, null, { provider: 'none' }])(
    'AC18: rejects %j and writes nothing',
    async (value) => {
      const home = await aiHome({ 'config.json': '{"provider":"cortex"}' });
      expect(await setProvider(home, value)).toBe('invalid');
      expect(readFileSync(join(home, 'Briefs', 'config.json'), 'utf8')).toBe(
        '{"provider":"cortex"}',
      );
    },
  );

  it('AC18: a malformed config is left untouched and reports error', async () => {
    const broken = '{"provider":"cortex","repo_clients":{"zespri-*":"Zespri"},}';
    const home = await aiHome({ 'config.json': broken });
    expect(await setProvider(home, 'copilot')).toBe('error');
    expect(readFileSync(join(home, 'Briefs', 'config.json'), 'utf8')).toBe(broken);
    expect(readdirSync(join(home, 'Briefs'))).toEqual(['config.json']);
  });

  it('AC18: an unwritable AI home reports error', async () => {
    const home = await aiHome();
    rmSync(join(home, 'Briefs'), { recursive: true });
    writeFileSync(join(home, 'Briefs'), 'a file, not a dir');
    expect(await setProvider(home, 'none')).toBe('error');
  });
});

describe('runNow', () => {
  it('AC17: runs exactly launchctl kickstart on the job, nothing else', async () => {
    const launchctl = vi.fn<Launchctl>(async () => 0);
    expect(await runNow(501, launchctl)).toBe('started');
    expect(launchctl).toHaveBeenCalledTimes(1);
    expect(launchctl).toHaveBeenCalledWith(['kickstart', `gui/501/${BRIEF_LABEL}`]);
    expect(BRIEF_LABEL).toBe('ai.nexus.brief');
    const argv = launchctl.mock.calls.flat(2).join(' ');
    expect(argv).not.toMatch(/python|gather|summarise|run\.py/);
  });

  it('AC17: an unknown service (exit 113) is not-installed', async () => {
    expect(await runNow(501, async () => 113)).toBe('not-installed');
  });

  it('AC17: any other failure is error', async () => {
    expect(await runNow(501, async () => 1)).toBe('error');
    expect(await runNow(501, async () => null)).toBe('error');
    expect(
      await runNow(501, async () => {
        throw new Error('spawn ENOENT');
      }),
    ).toBe('error');
  });
});

describe('createBriefWatcher', () => {
  it('AC15: pushes on start and again only when the Briefs dir changes', async () => {
    const home = await aiHome({ '2026-12-01.md': '# one' });
    const onUpdate = vi.fn();
    const watcher = createBriefWatcher({ aiHome: home, now: () => TUESDAY_9AM, onUpdate });
    await watcher.poll();
    await watcher.poll();
    expect(onUpdate).toHaveBeenCalledTimes(1);
    writeFileSync(join(home, 'Briefs', '2026-12-01.md'), '# two, longer');
    await watcher.poll();
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(onUpdate.mock.calls[1]?.[0].brief.body).toBe('# two, longer');
    expect(watcher.latest()?.brief?.body).toBe('# two, longer');
  });

  it('AC16: pushes when the clock crosses 08:45 with no file change', async () => {
    const home = await aiHome({ '2026-11-30.md': '# old' });
    let now = new Date(2026, 11, 1, 8, 44);
    const onUpdate = vi.fn();
    const watcher = createBriefWatcher({ aiHome: home, now: () => now, onUpdate });
    await watcher.poll();
    now = new Date(2026, 11, 1, 8, 45);
    await watcher.poll();
    expect(onUpdate.mock.calls.map(([push]) => push.state)).toEqual(['stale', 'missing']);
  });

  it('starts and stops its timer', () => {
    vi.useFakeTimers();
    const watcher = createBriefWatcher({ aiHome: '/nonexistent', onUpdate: () => {}, pollMs: 10 });
    watcher.start();
    watcher.stop();
    vi.useRealTimers();
  });
});

const BRIEF_JSON = JSON.stringify({
  needs: [
    {
      id: 'pr:nexus#12',
      sig: 'abc123def456',
      client: 'Nexus',
      ticket: 'MCS27-18',
      text: 'nexus PR #12 · waiting on your review',
      url: 'https://github.com/acme/nexus/pull/12',
      age: 2,
    },
  ],
  inflight: [
    {
      id: 'ticket:MCS27-3',
      sig: '212d64de42e7',
      client: 'Zespri',
      ticket: 'MCS27-3',
      text: 'MCS27-3 · in-review',
      url: '',
      age: 0,
    },
  ],
  more: 2,
  deferred: [],
  date: '2026-12-01',
  generated_at: '2026-12-01T07:00:00',
  provider: 'none',
});

const briefHome = (files: Record<string, string> = {}) =>
  aiHome({
    '2026-12-01.md': '## Needs you (1)\n- Nexus · x',
    '2026-12-01.brief.json': BRIEF_JSON,
    ...files,
  });

const deferredFile = (home: string) => join(home, 'Briefs', 'deferred.json');
const readDeferred = (home: string) => JSON.parse(readFileSync(deferredFile(home), 'utf8'));
const ids = (items: { id: string }[] | undefined) => items?.map((item) => item.id);

describe('readBrief sections', () => {
  it('AC62: reads brief.json into Needs you / In flight with deferred.json applied', async () => {
    const home = await briefHome({ 'deferred.json': '{"ticket:MCS27-3":{"mode":"forever"}}' });
    const sections = (await readBrief(home, TUESDAY_9AM)).brief?.sections;
    expect(ids(sections?.needs)).toEqual(['pr:nexus#12']);
    expect(sections?.inflight).toEqual([]);
    expect(sections?.more).toBe(2);
    expect(ids(sections?.deferred)).toEqual(['ticket:MCS27-3']);
  });

  it('AC62: an older brief without brief.json falls back to the markdown body', async () => {
    const home = await aiHome({ '2026-12-01.md': '# today' });
    const push = await readBrief(home, TUESDAY_9AM);
    expect(push.brief?.sections).toBeNull();
    expect(push.brief?.body).toBe('# today');
  });

  it('AC62: a malformed brief.json falls back to the markdown body, never throws', async () => {
    const home = await aiHome({ '2026-12-01.md': '# today', '2026-12-01.brief.json': '{nope' });
    expect((await readBrief(home, TUESDAY_9AM)).brief?.sections).toBeNull();
  });

  it('AC61: a malformed deferred.json hides nothing', async () => {
    const home = await briefHome({ 'deferred.json': '[1,2' });
    const sections = (await readBrief(home, TUESDAY_9AM)).brief?.sections;
    expect(ids(sections?.needs)).toEqual(['pr:nexus#12']);
    expect(ids(sections?.inflight)).toEqual(['ticket:MCS27-3']);
  });
});

describe('setDeferral / clearDeferral', () => {
  it('AC61: an unreadable deferred.json is never overwritten', async () => {
    const home = await aiHome({ 'deferred.json': '{"pr:a#1":{"mode":"forever"}}' });
    const file = join(home, 'Briefs', 'deferred.json');
    chmodSync(file, 0o000);
    try {
      expect(await setDeferral(home, 'pr:a#2', 'forever', null, TUESDAY_9AM)).toBe('error');
    } finally {
      chmodSync(file, 0o600);
    }
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'pr:a#1': { mode: 'forever' } });
  });

  it('AC63: deferrals made at the same moment are all kept', async () => {
    const home = await aiHome();
    const ids = ['pr:a#1', 'pr:a#2', 'pr:a#3', 'ticket:MCS27-3'];
    await Promise.all(ids.map((id) => setDeferral(home, id, 'forever', null, TUESDAY_9AM)));
    const saved = JSON.parse(readFileSync(join(home, 'Briefs', 'deferred.json'), 'utf8'));
    expect(Object.keys(saved).sort()).toEqual([...ids].sort());
  });

  it('AC63: Defer for a week hides the item immediately and writes until = today+7', async () => {
    const home = await briefHome();
    const onUpdate = vi.fn();
    const watcher = createBriefWatcher({ aiHome: home, now: () => TUESDAY_9AM, onUpdate });
    await watcher.poll();
    expect(await setDeferral(home, 'pr:nexus#12', 'week', null, TUESDAY_9AM)).toBe('saved');
    expect(readDeferred(home)).toEqual({ 'pr:nexus#12': { mode: 'week', until: '2026-12-08' } });
    await watcher.poll();
    const pushed = onUpdate.mock.calls[1]?.[0];
    expect(ids(pushed.brief.sections.needs)).toEqual([]);
    expect(ids(pushed.brief.sections.deferred)).toEqual(['pr:nexus#12']);
  });

  it('AC63: Defer until it changes stores the sig and keeps other entries', async () => {
    const home = await briefHome({ 'deferred.json': '{"repo:x":{"mode":"forever"}}' });
    expect(await setDeferral(home, 'ticket:MCS27-3', 'change', '212d64de42e7', TUESDAY_9AM)).toBe(
      'saved',
    );
    expect(readDeferred(home)).toEqual({
      'repo:x': { mode: 'forever' },
      'ticket:MCS27-3': { mode: 'change', sig: '212d64de42e7' },
    });
    expect(readdirSync(join(home, 'Briefs')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('AC63: Undefer shows the item again; an unknown id is a no-op saved', async () => {
    const home = await briefHome({ 'deferred.json': '{"pr:nexus#12":{"mode":"forever"}}' });
    expect(ids((await readBrief(home, TUESDAY_9AM)).brief?.sections?.needs)).toEqual([]);
    expect(await clearDeferral(home, 'pr:nexus#12')).toBe('saved');
    expect(ids((await readBrief(home, TUESDAY_9AM)).brief?.sections?.needs)).toEqual([
      'pr:nexus#12',
    ]);
    expect(await clearDeferral(home, 'pr:unknown#1')).toBe('saved');
    expect(readDeferred(home)).toEqual({});
  });

  it('AC63: Undefer with no deferred.json writes nothing', async () => {
    const home = await briefHome();
    expect(await clearDeferral(home, 'pr:nexus#12')).toBe('saved');
    expect(readdirSync(join(home, 'Briefs'))).not.toContain('deferred.json');
  });

  it('AC61: a malformed deferred.json is refused and left untouched', async () => {
    const home = await briefHome({ 'deferred.json': '{broken' });
    expect(await setDeferral(home, 'pr:nexus#12', 'forever', null, TUESDAY_9AM)).toBe('error');
    expect(await clearDeferral(home, 'pr:nexus#12')).toBe('error');
    expect(readFileSync(deferredFile(home), 'utf8')).toBe('{broken');
  });

  it.each([
    ['job:x', 'forever', null],
    ['pr:a\nb', 'forever', null],
    [42, 'forever', null],
    ['pr:nexus#12', 'snooze', null],
    ['pr:nexus#12', undefined, null],
    ['pr:nexus#12', 'change', null],
    ['pr:nexus#12', 'change', 'NOT-HEX'],
    ['pr:nexus#12', 'change', 'abc'],
  ])('AC63: setDeferral(%j, %j, %j) is invalid and writes nothing', async (id, mode, sig) => {
    const home = await briefHome();
    expect(await setDeferral(home, id, mode, sig, TUESDAY_9AM)).toBe('invalid');
    expect(readdirSync(join(home, 'Briefs'))).not.toContain('deferred.json');
  });

  it.each(['', 'ticket:', null, '../deferred'])(
    'AC63: clearDeferral(%j) is invalid',
    async (id) => {
      expect(await clearDeferral(await briefHome(), id)).toBe('invalid');
    },
  );

  it('AC63: an unwritable AI home reports error', async () => {
    const home = await aiHome();
    writeFileSync(join(home, 'file'), '');
    expect(await setDeferral(join(home, 'file'), 'pr:a#1', 'forever', null, TUESDAY_9AM)).toBe(
      'error',
    );
  });

  it('AC64: Defer never touches the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const home = await briefHome();
    await setDeferral(home, 'pr:nexus#12', 'forever', null, TUESDAY_9AM);
    await clearDeferral(home, 'pr:nexus#12');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
