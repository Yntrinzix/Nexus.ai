export interface InsetOps {
  insert: (css: string) => Promise<string>;
  remove: (key: string) => Promise<void>;
}

/**
 * Keeps at most one inset stylesheet on the board. Calls may overlap (resize storms, show/hide);
 * a single drain loop always converges on the latest request, so no stale CSS is applied or leaked.
 */
export const createInsetApplier = (ops: InsetOps) => {
  let desired: number | null = null;
  let applied: { key: string; width: number } | null = null;
  let running = false;
  let current: Promise<void> = Promise.resolve();

  const drain = async () => {
    running = true;
    try {
      while ((applied?.width ?? null) !== desired) {
        if (applied) {
          const { key } = applied;
          applied = null;
          await ops.remove(key).catch(() => undefined);
          continue;
        }
        const width = desired;
        if (width === null) break;
        // Only sideways overflow is clipped: hiding both axes stopped long lists scrolling while the terminal showed.
        const key = await ops.insert(`html{width:${width}px;overflow-x:hidden;overflow-y:auto}`);
        applied = { key, width };
      }
    } finally {
      running = false;
    }
  };

  return {
    apply: (width: number | null): Promise<void> => {
      desired = width;
      // `running` flips in the same synchronous step as the final convergence check, so no request is lost.
      if (!running) current = drain();
      return current;
    },
    /** The board reloaded: its stylesheet is gone, so the next apply must insert again. */
    forget: () => {
      applied = null;
    },
  };
};
