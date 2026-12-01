import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEF_LABEL,
  createBriefWatcher,
  type Launchctl,
  readBrief,
  runNow,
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
