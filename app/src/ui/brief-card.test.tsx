// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BriefItem, BriefPush, BriefSections, BriefView } from '../core/brief';
import type { DeferReply, OpenUrlReply, RunBriefReply, SetProviderReply } from '../shared/ipc';
import { BriefCard } from './brief-card';
import { TooltipProvider } from './components/ui/tooltip';

const view = (over: Partial<BriefView> = {}): BriefView => ({
  date: '2026-12-01',
  generatedAt: new Date(2026, 11, 1, 7, 30).getTime(),
  provider: 'cortex',
  sources: [],
  body: '# Morning brief\n\n## Nexus\n- MCS27-18 review waiting\nplain line',
  sections: null,
  ...over,
});

const push = (over: Partial<BriefPush> = {}): BriefPush => ({
  brief: view(),
  state: 'fresh',
  provider: 'cortex',
  ...over,
});

const setup = (initial: BriefPush | null) => {
  const onRunNow = vi.fn(async (): Promise<RunBriefReply> => 'started');
  const onSetProvider = vi.fn(async (_value: string): Promise<SetProviderReply> => 'saved');
  const onDefer = vi.fn(
    async (_id: string, _mode: string, _sig: string): Promise<DeferReply> => 'saved',
  );
  const onUndefer = vi.fn(async (_id: string): Promise<DeferReply> => 'saved');
  const onOpenUrl = vi.fn(async (_url: string): Promise<OpenUrlReply> => 'opened');
  const card = (next: BriefPush | null) => (
    <TooltipProvider>
      <BriefCard
        push={next}
        onRunNow={onRunNow}
        onSetProvider={onSetProvider}
        onDefer={onDefer}
        onUndefer={onUndefer}
        onOpenUrl={onOpenUrl}
      />
    </TooltipProvider>
  );
  const utils = render(card(initial));
  return {
    ...utils,
    onRunNow,
    onSetProvider,
    onDefer,
    onUndefer,
    onOpenUrl,
    rerenderWith: (next: BriefPush | null) => utils.rerender(card(next)),
  };
};

const card = () => document.querySelector<HTMLElement>('.brief-card');
const settle = () => act(async () => {});

afterEach(cleanup);

// jsdom lacks ResizeObserver; Radix Tooltip measures its trigger with it once opened by focus.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

describe('BriefCard', () => {
  it('AC15: shows the generated time and provider', () => {
    setup(push());
    expect(card()?.textContent).toContain('07:30');
    expect(card()?.textContent).toContain('cortex');
  });

  it('AC15: provider none reads as Facts only', () => {
    setup(push({ brief: view({ provider: 'Facts only' }), provider: 'none' }));
    expect(card()?.textContent).toContain('Facts only');
  });

  it('AC15: renders headings and bullets as text elements', () => {
    setup(push());
    expect(screen.getByRole('heading', { name: 'Nexus' })).toBeTruthy();
    expect(screen.getByRole('listitem').textContent).toBe('MCS27-18 review waiting');
    expect(card()?.textContent).toContain('plain line');
  });

  it('AC15: brief content is never injected as HTML', () => {
    setup(push({ brief: view({ body: '<img src=x onerror=alert(1)>\n- <b>bold</b>' }) }));
    expect(card()?.querySelector('img')).toBeNull();
    expect(card()?.querySelector('b')).toBeNull();
    expect(card()?.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('AC16: one amber chip per ⚠/✗ source with the reason as tooltip', async () => {
    setup(
      push({
        brief: view({
          sources: [
            { name: 'git', status: 'ok', reason: '' },
            { name: 'jira', status: 'warn', reason: 'slow' },
            { name: 'calendar', status: 'fail', reason: 'timeout' },
          ],
        }),
      }),
    );
    const chips = [...document.querySelectorAll<HTMLElement>('.source-chip')];
    expect(chips.map((chip) => chip.textContent)).toEqual(['jira', 'calendar']);
    expect(chips.every((chip) => chip.className.includes('amber'))).toBe(true);
    await act(async () => chips[1]?.focus());
    expect((await screen.findAllByText('timeout')).length).toBeGreaterThan(0);
  });

  it("AC16: shows Brief didn't run on a weekday after 08:45 with no brief today", () => {
    setup(push({ state: 'missing', brief: view({ date: '2026-11-30' }) }));
    expect(card()?.dataset.state).toBe('missing');
    expect(card()?.className).toContain('destructive');
    expect(within(card() as HTMLElement).getByRole('alert').textContent).toBe("Brief didn't run");
  });

  it('AC16: a stale brief (weekend / before 08:45) is not red', () => {
    setup(push({ state: 'stale', brief: view({ date: '2026-11-27' }) }));
    expect(card()?.className).not.toContain('destructive');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(card()?.textContent).toContain('2026-11-27');
  });

  it('AC17: Run now calls the API and reports not-installed', async () => {
    const { onRunNow } = setup(push());
    onRunNow.mockResolvedValueOnce('not-installed');
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    await settle();
    expect(onRunNow).toHaveBeenCalledTimes(1);
    expect(card()?.textContent).toContain('The brief job isn’t installed');
  });

  it('AC17: a new brief clears an old Run now note, so "isn’t installed" never outlives the install', async () => {
    const { onRunNow, rerenderWith } = setup(push({ brief: null, state: 'missing' }));
    onRunNow.mockResolvedValueOnce('not-installed');
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    await settle();
    expect(card()?.textContent).toContain('The brief job isn’t installed');
    rerenderWith(push({ brief: view({ generatedAt: 99 }) }));
    expect(card()?.textContent).not.toContain('isn’t installed');
  });

  it('AC17: Run now reports started and error', async () => {
    const { onRunNow } = setup(push());
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    await settle();
    expect(card()?.textContent).toContain('Brief started');
    onRunNow.mockResolvedValueOnce('error');
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    await settle();
    expect(card()?.textContent).toContain('Couldn’t start the brief');
  });

  it('AC18: the provider select offers none/cortex/copilot and writes the choice', async () => {
    const { onSetProvider } = setup(push());
    const select = screen.getByRole('combobox', { name: 'Brief provider' }) as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual([
      'none',
      'cortex',
      'copilot',
    ]);
    expect(select.value).toBe('cortex');
    fireEvent.change(select, { target: { value: 'copilot' } });
    await settle();
    expect(onSetProvider).toHaveBeenCalledWith('copilot');
  });

  it('AC18: a rejected provider write is reported', async () => {
    const { onSetProvider } = setup(push());
    onSetProvider.mockResolvedValueOnce('error');
    fireEvent.change(screen.getByRole('combobox', { name: 'Brief provider' }), {
      target: { value: 'none' },
    });
    await settle();
    expect(card()?.textContent).toContain('Couldn’t save the provider');
  });

  it('AC19: no brief at all, empty body and all-✗ sources render without crashing', () => {
    const { rerenderWith } = setup(null);
    expect(card()).not.toBeNull();
    const all = (body: string) =>
      push({
        brief: view({
          body,
          provider: '',
          sources: [
            { name: 'git', status: 'fail', reason: 'no repo' },
            { name: 'jira', status: 'fail', reason: 'auth' },
          ],
        }),
      });
    for (const next of [
      push({ brief: null, state: 'missing', provider: null }),
      all(''),
      all('\n\n'),
    ])
      rerenderWith(next);
    expect(document.querySelectorAll('.source-chip')).toHaveLength(2);
  });

  it('AC15: collapses so session cards stay on screen', () => {
    setup(push());
    const toggle = screen.getByRole('button', { name: /Morning brief/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('heading', { name: 'Nexus' })).toBeNull();
  });

  describe('sections (Round 2)', () => {
    const item = (over: Partial<BriefItem> = {}): BriefItem => ({
      id: 'pr:nexus#12',
      sig: 'abc123def456',
      client: 'Nexus',
      ticket: 'MCS27-18',
      text: 'nexus PR #12 · waiting on your review',
      url: 'https://github.com/acme/nexus/pull/12',
      age: 2,
      section: 'needs',
      ...over,
    });
    const ticket = item({
      id: 'ticket:MCS27-3',
      sig: '212d64de42e7',
      client: 'Zespri',
      ticket: 'MCS27-3',
      text: 'MCS27-3 · in-review',
      url: '',
    });
    const withSections = (over: Partial<BriefSections> = {}) =>
      push({
        brief: view({
          sections: {
            needs: [item()],
            inflight: [ticket],
            worth: [],
            more: 2,
            deferred: [],
            ...over,
          },
        }),
      });
    const actions = (name: RegExp) => {
      fireEvent.click(screen.getByRole('button', { name }));
      return screen.getByRole('menu');
    };

    it('AC50: renders Needs you and In flight with counts, client chips and +N more', () => {
      setup(withSections());
      expect(screen.getByRole('heading', { name: 'Needs you (1)' })).not.toBeNull();
      expect(screen.getByRole('heading', { name: 'In flight (3)' })).not.toBeNull();
      expect(card()?.textContent).toContain('+2 more');
      expect(card()?.textContent).toContain('nexus PR #12 · waiting on your review');
      expect(
        [...document.querySelectorAll('.client-chip')].map((chip) => chip.textContent),
      ).toEqual(['Nexus', 'Zespri']);
      expect(screen.queryByRole('heading', { name: 'Nexus' })).toBeNull();
      expect(card()?.textContent).toContain('0 deferred');
    });

    it('AC50: empty sections say so', () => {
      setup(withSections({ needs: [], inflight: [], more: 0 }));
      expect(card()?.textContent).toContain('Nothing waiting on you');
      expect(card()?.textContent).toContain('Nothing in flight');
    });

    it('AC62: an older brief without sections still renders the markdown body', () => {
      setup(push());
      expect(screen.getByRole('heading', { name: 'Nexus' })).not.toBeNull();
      expect(screen.queryByRole('heading', { name: /Needs you/ })).toBeNull();
    });

    it('AC63: each item offers the three Defer choices, until it changes first', () => {
      setup(withSections());
      const menu = actions(/Actions for MCS27-3/);
      expect(
        within(menu)
          .getAllByRole('menuitem')
          .map((entry) => entry.textContent),
      ).toEqual(['Defer until it changes', 'Defer for a week', 'Defer for good']);
    });

    it.each([
      ['Defer until it changes', 'change'],
      ['Defer for a week', 'week'],
      ['Defer for good', 'forever'],
    ])('AC63: %s sends id, mode and sig to main', async (label, mode) => {
      const { onDefer } = setup(withSections());
      fireEvent.click(
        within(actions(/Actions for MCS27-18/)).getByRole('menuitem', { name: label }),
      );
      await settle();
      expect(onDefer).toHaveBeenCalledWith('pr:nexus#12', mode, 'abc123def456');
      expect(screen.queryByRole('menu')).toBeNull();
    });

    it('AC63: a deferred item hides as soon as main pushes, with no rerun', async () => {
      const { rerenderWith } = setup(withSections());
      rerenderWith(withSections({ needs: [], deferred: [item()] }));
      expect(screen.getByRole('heading', { name: 'Needs you (0)' })).not.toBeNull();
      expect(card()?.textContent).not.toContain('waiting on your review');
      expect(card()?.textContent).toContain('1 deferred');
    });

    it('AC63: a failed Defer is reported', async () => {
      const { onDefer } = setup(withSections());
      onDefer.mockResolvedValueOnce('error');
      fireEvent.click(
        within(actions(/Actions for MCS27-18/)).getByRole('menuitem', { name: 'Defer for good' }),
      );
      await settle();
      expect(card()?.textContent).toContain('Couldn’t defer that');
    });

    it('AC63: N deferred expands to a list with Undefer', async () => {
      const { onUndefer } = setup(
        withSections({ deferred: [item({ id: 'repo:old', text: 'old repo' })] }),
      );
      const toggle = screen.getByRole('button', { name: '1 deferred' });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(card()?.textContent).not.toContain('old repo');
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(card()?.textContent).toContain('old repo');
      fireEvent.click(screen.getByRole('button', { name: 'Undefer old repo' }));
      await settle();
      expect(onUndefer).toHaveBeenCalledWith('repo:old');
    });

    it('AC64: a GitHub item gets Open, which asks main to open its URL', async () => {
      const { onOpenUrl, onDefer } = setup(withSections());
      const menu = actions(/Actions for MCS27-18/);
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Open on GitHub' }));
      await settle();
      expect(onOpenUrl).toHaveBeenCalledWith('https://github.com/acme/nexus/pull/12');
      expect(onDefer).not.toHaveBeenCalled();
    });

    it('AC64: a Jira item gets Open in Jira', () => {
      setup(
        withSections({
          inflight: [{ ...ticket, url: 'https://zespri.atlassian.net/browse/MCS27-3' }],
        }),
      );
      expect(
        within(actions(/Actions for MCS27-3/)).getByRole('menuitem', { name: 'Open in Jira' }),
      ).not.toBeNull();
    });

    it.each(['', 'javascript:alert(1)', 'http://github.com/acme', 'https://github.com.evil.com/x'])(
      'AC64: url %j gets no Open action',
      (url) => {
        setup(withSections({ needs: [item({ url })] }));
        const menu = actions(/Actions for MCS27-18/);
        expect(within(menu).queryByRole('menuitem', { name: /^Open/ })).toBeNull();
      },
    );

    it('AC63: item text is rendered as text, never HTML', () => {
      setup(
        withSections({
          needs: [item({ text: '<img src=x onerror=alert(1)>', client: '<b>x</b>' })],
        }),
      );
      expect(card()?.querySelector('img, b')).toBeNull();
      expect(card()?.textContent).toContain('<img src=x onerror=alert(1)>');
    });
    describe('Worth a look (Round 3)', () => {
      const worth = item({
        id: 'worth:approved-unmerged:nexus#12',
        sig: 'feedbeef01',
        client: 'Nexus',
        ticket: 'MCS27-40',
        text: 'nexus PR #12 approved 4d ago, still open',
        section: 'worth',
      });
      const headings = () =>
        screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);

      it('AC66: Worth a look (n) sits between Needs you and In flight', () => {
        setup(withSections({ worth: [worth] }));
        expect(headings()).toEqual(['Needs you (1)', 'Worth a look (1)', 'In flight (3)']);
        expect(card()?.textContent).toContain('approved 4d ago, still open');
      });

      it('AC66: no Worth a look heading when there is nothing in it', () => {
        setup(withSections());
        expect(screen.queryByRole('heading', { name: /Worth a look/ })).toBeNull();
      });

      it('AC67: a worth item defers through the same menu', async () => {
        const { onDefer } = setup(withSections({ worth: [worth] }));
        const menu = actions(/Actions for MCS27-40/);
        expect(within(menu).getByRole('menuitem', { name: 'Open on GitHub' })).not.toBeNull();
        fireEvent.click(within(menu).getByRole('menuitem', { name: 'Defer for good' }));
        await settle();
        expect(onDefer).toHaveBeenCalledWith(worth.id, 'forever', 'feedbeef01');
      });
    });
  });
});
