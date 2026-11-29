import { freezeOrder, type RowView } from './core/board';
import type { NexusApi } from './preload';
import type { BoardPush, SettingKey, SettingsView } from './shared/ipc';
import {
  bannerFor,
  DENIED_TEXT,
  EMPTY_TEXT,
  FIRST_RUN_TEXT,
  focusOutcome,
  NOT_FOUND_TEXT,
  type RowModel,
  rowModel,
} from './view';

declare global {
  interface Window {
    nexus?: NexusApi;
  }
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};

const byId = <T extends HTMLElement>(id: string, type: new () => T) => {
  const node = document.getElementById(id);
  if (!(node instanceof type)) throw new Error(`Missing #${id}`);
  return node;
};

export const startBoard = (api: NexusApi) => {
  const list = byId('rows', HTMLUListElement);
  list.tabIndex = -1;
  const banner = byId('banner', HTMLDivElement);
  const bannerText = byId('banner-text', HTMLSpanElement);
  const bannerButton = byId('banner-action', HTMLButtonElement);
  const toggles: Record<SettingKey, HTMLInputElement> = {
    keepOnTop: byId('keep-on-top', HTMLInputElement),
    notifyDetails: byId('notify-details', HTMLInputElement),
  };

  let latest: BoardPush | null = null;
  let shown: RowView[] = [];
  let hovering = false;
  let focusDenied = false;
  const dismissedIds = new Set<string>();
  const notFoundIds = new Set<string>();

  const focus = async (id: string) => {
    const outcome = focusOutcome(await api.focusSession(id));
    if (outcome === 'none') return;
    if (outcome === 'not-found') notFoundIds.add(id);
    else focusDenied = true;
    render();
  };

  // A click or Enter on ✕ leaves focus on a removed node; keep it in the list instead:
  // next row, else previous, else the list itself. Focus outside the list is left alone.
  const dismiss = (id: string) => {
    const focusWasInList = list.contains(document.activeElement);
    const index = shown.findIndex((row) => row.id === id);
    const neighbourId = (shown[index + 1] ?? shown[index - 1])?.id;
    dismissedIds.add(id);
    shown = shown.filter((row) => row.id !== id);
    render();
    if (focusWasInList) {
      const rows = [...list.querySelectorAll<HTMLElement>('li.row')];
      const neighbour = rows.find((row) => row.dataset.id === neighbourId);
      (neighbour ?? list).focus({ preventScroll: true });
    }
    void api.dismissSession(id);
  };

  const rowElement = (model: RowModel) => {
    const item = el('li', `row state-${model.state}${model.gone ? ' gone' : ''}`);
    item.dataset.id = model.id;
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.addEventListener('click', () => void focus(model.id));
    item.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target === item) void focus(model.id);
    });

    const main = el('div', 'main');
    const head = el('div', 'head');
    head.append(el('span', 'repo', model.repo), el('span', 'title', model.title));
    main.append(head);
    if (model.waitingFor) main.append(el('div', 'waiting', model.waitingFor));
    if (model.notFound) main.append(el('div', 'notice', NOT_FOUND_TEXT));

    const close = el('button', 'dismiss', '✕');
    close.type = 'button';
    close.title = 'Dismiss';
    close.setAttribute('aria-label', `Dismiss ${model.title}`);
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      dismiss(model.id);
    });
    close.addEventListener('keydown', (event) => event.stopPropagation());

    item.append(el('span', 'icon', model.icon), main, el('span', 'age', model.age), close);
    return item;
  };

  const renderBanner = () => {
    const kind = latest ? bannerFor(latest, focusDenied) : null;
    banner.hidden = kind === null;
    banner.className = `banner ${kind ?? ''}`;
    bannerText.textContent =
      kind === 'denied' ? DENIED_TEXT : kind === 'first-run' ? FIRST_RUN_TEXT : '';
    bannerButton.hidden = kind !== 'denied';
  };

  // Rows are rebuilt on every push (incl. the age tick), so carry focus and scroll across.
  const focusedTarget = () => {
    const active = document.activeElement;
    const row = active instanceof HTMLElement ? active.closest<HTMLElement>('li.row') : null;
    if (!row?.dataset.id || !list.contains(row)) return null;
    return { id: row.dataset.id, onDismiss: active !== row };
  };

  const render = () => {
    renderBanner();
    const target = focusedTarget();
    const { scrollTop } = list;
    const items = shown.map((row) => rowElement(rowModel(row, notFoundIds)));
    list.replaceChildren(...(items.length > 0 ? items : [el('li', 'empty', EMPTY_TEXT)]));
    list.scrollTop = scrollTop;
    const row = target && items.find((item) => item.dataset.id === target.id);
    if (!row) return;
    const next = target.onDismiss ? row.querySelector<HTMLElement>('.dismiss') : row;
    next?.focus({ preventScroll: true });
  };

  const applySettings = (settings: SettingsView) => {
    toggles.keepOnTop.checked = settings.keepOnTop;
    toggles.notifyDetails.checked = settings.notifyDetails;
  };

  const syncRows = () => {
    if (!latest) return;
    const nextIds = new Set(latest.rows.map((row) => row.id));
    // Keep a dismissed id only until main stops sending it, so it never flashes back.
    for (const id of dismissedIds) if (!nextIds.has(id)) dismissedIds.delete(id);
    const next = latest.rows.filter((row) => !dismissedIds.has(row.id));
    shown = hovering ? freezeOrder(shown, next, dismissedIds) : next;
    const present = new Set(shown.map((row) => row.id));
    for (const id of notFoundIds) if (!present.has(id)) notFoundIds.delete(id);
  };

  list.addEventListener('mouseenter', () => {
    hovering = true;
  });
  const releaseHover = () => {
    if (!hovering) return;
    hovering = false;
    syncRows();
    render();
  };
  list.addEventListener('mouseleave', releaseHover);
  // mouseleave never fires if the window loses focus or hides with the pointer over the list.
  window.addEventListener('blur', releaseHover);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseHover();
  });

  for (const [key, input] of Object.entries(toggles) as [SettingKey, HTMLInputElement][]) {
    input.addEventListener('change', () => void api.setSetting(key, input.checked));
  }
  bannerButton.addEventListener('click', () => void api.openAutomationSettings());

  void api.getSettings().then(applySettings);
  render();

  return api.onSessions((push) => {
    latest = push;
    if (push.permission === 'granted') focusDenied = false;
    applySettings(push.settings);
    syncRows();
    render();
  });
};

if (window.nexus) startBoard(window.nexus);
