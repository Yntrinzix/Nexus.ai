import { type OwnedPane, parsePanes, parseProcessParents } from '../core/owned';
import { listPanesArgv, type TmuxRunner } from './tmux';

export interface OwnedSnapshot {
  panes: Map<string, OwnedPane[]>;
  parents: Map<number, number>;
}

/** Panes and the process tree in one tick, so ancestry never lags the mapping it is joined to. */
export const refreshOwned = async (o: {
  run: TmuxRunner;
  tmux: string;
  socket: string;
  socketExists: boolean;
  ps: () => Promise<string>;
}): Promise<OwnedSnapshot> => {
  if (!o.socketExists) return { panes: new Map(), parents: new Map() };
  const [panes, parents] = await Promise.all([
    o
      .run(o.tmux, listPanesArgv(o.socket))
      .then((r) => parsePanes(r.stdout))
      .catch(() => new Map<string, OwnedPane[]>()),
    o
      .ps()
      .then(parseProcessParents)
      .catch(() => new Map<number, number>()),
  ]);
  return { panes, parents };
};
