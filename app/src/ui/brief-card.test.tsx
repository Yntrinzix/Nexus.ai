// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BriefPush, BriefView } from '../core/brief';
import type { RunBriefReply, SetProviderReply } from '../shared/ipc';
import { BriefCard } from './brief-card';
import { TooltipProvider } from './components/ui/tooltip';

const view = (over: Partial<BriefView> = {}): BriefView => ({
  date: '2026-12-01',
  generatedAt: new Date(2026, 11, 1, 7, 30).getTime(),
  provider: 'cortex',
  sources: [],
  body: '# Morning brief\n\n## Nexus\n- MCS27-18 review waiting\nplain line',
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
  const utils = render(
    <TooltipProvider>
      <BriefCard push={initial} onRunNow={onRunNow} onSetProvider={onSetProvider} />
    </TooltipProvider>,
  );
  return { ...utils, onRunNow, onSetProvider };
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
    const { onRunNow, onSetProvider, rerender } = setup(push({ brief: null, state: 'missing' }));
    onRunNow.mockResolvedValueOnce('not-installed');
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    await settle();
    expect(card()?.textContent).toContain('The brief job isn’t installed');
    rerender(
      <TooltipProvider>
        <BriefCard
          push={push({ brief: view({ generatedAt: 99 }) })}
          onRunNow={onRunNow}
          onSetProvider={onSetProvider}
        />
      </TooltipProvider>,
    );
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
    const { rerender } = setup(null);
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
      rerender(
        <TooltipProvider>
          <BriefCard
            push={next}
            onRunNow={async () => 'started'}
            onSetProvider={async () => 'saved'}
          />
        </TooltipProvider>,
      );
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
});
