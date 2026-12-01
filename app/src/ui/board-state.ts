import type { RowView } from '../core/board';
import { freezeOrder } from '../core/board';
import type { BoardPush } from '../shared/ipc';
import type { FocusOutcome } from '../view';

/** Renderer-side board state; every transition returns a new object so React can diff it. */
export interface BoardState {
  latest: BoardPush | null;
  /** What is on screen: the latest rows, or the frozen order while hovered (AC39). */
  shown: RowView[];
  hovering: boolean;
  focusDenied: boolean;
  /** Hidden at once on ✕; kept only until main stops sending the id, so it never flashes back. */
  dismissedIds: ReadonlySet<string>;
  notFoundIds: ReadonlySet<string>;
}

export const initialBoard: BoardState = {
  latest: null,
  shown: [],
  hovering: false,
  focusDenied: false,
  dismissedIds: new Set(),
  notFoundIds: new Set(),
};

const sync = (state: BoardState): BoardState => {
  if (!state.latest) return state;
  const nextIds = new Set(state.latest.rows.map((row) => row.id));
  const dismissedIds = new Set([...state.dismissedIds].filter((id) => nextIds.has(id)));
  const next = state.latest.rows.filter((row) => !dismissedIds.has(row.id));
  const shown = state.hovering ? freezeOrder(state.shown, next, dismissedIds) : next;
  const present = new Set(shown.map((row) => row.id));
  const notFoundIds = new Set([...state.notFoundIds].filter((id) => present.has(id)));
  return { ...state, shown, dismissedIds, notFoundIds };
};

export const receive = (state: BoardState, push: BoardPush): BoardState =>
  sync({
    ...state,
    latest: push,
    focusDenied: push.permission === 'granted' ? false : state.focusDenied,
  });

export const setHover = (state: BoardState, hovering: boolean): BoardState =>
  state.hovering === hovering ? state : sync({ ...state, hovering });

export const dismissRow = (state: BoardState, id: string): BoardState => ({
  ...state,
  dismissedIds: new Set([...state.dismissedIds, id]),
  shown: state.shown.filter((row) => row.id !== id),
});

export const applyFocusOutcome = (
  state: BoardState,
  id: string,
  outcome: FocusOutcome,
): BoardState =>
  outcome === 'not-found'
    ? { ...state, notFoundIds: new Set([...state.notFoundIds, id]) }
    : outcome === 'denied'
      ? { ...state, focusDenied: true }
      : state;

/** Where keyboard focus goes after ✕: the next card, else the previous one, else nowhere. */
export const neighbourOf = (ids: readonly string[], id: string) => {
  const index = ids.indexOf(id);
  return index < 0 ? undefined : (ids[index + 1] ?? ids[index - 1]);
};
