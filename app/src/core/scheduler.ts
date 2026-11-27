import type { SessionState } from './record';

export interface NotifyInput {
  id: string;
  state: SessionState | 'stale';
  needsYouSince?: number | undefined;
  gone?: boolean;
}

export interface ObserveOptions {
  /** True for the first scan at startup and the first scan after system wake (AC20). */
  initial: boolean;
}

export const SETTLE_MS = 3000;

interface Seen {
  needsYou: boolean;
  /** needs-you ignoring gone, so a gone→alive flip is not a new entry (QA-T2-006). */
  rawNeedsYou: boolean;
  needsYouSince: number | undefined;
}

const isNeedsYou = (input: NotifyInput) => input.state === 'needs-you' && !input.gone;

/**
 * Decides when a needs-you notification fires (AC19–22). Clock is injected via `now`.
 * Main calls `observe` on every snapshot, `due` on a timer, and `closeIds` to close delivered ones.
 */
export class NotifyScheduler {
  private seen = new Map<string, Seen>();
  private pending = new Map<string, number>();
  private delivered = new Set<string>();
  private toClose = new Set<string>();

  observe(inputs: readonly NotifyInput[], now: number, { initial }: ObserveOptions): void {
    const next = new Map<string, Seen>(
      inputs.map((input) => [
        input.id,
        {
          needsYou: isNeedsYou(input),
          rawNeedsYou: input.state === 'needs-you',
          needsYouSince: input.needsYouSince,
        },
      ]),
    );

    // A pre-sleep entry must not fire after wake; delivered ones that went stale are closed.
    if (initial) this.pending.clear();

    for (const [id, current] of next) {
      const previous = this.seen.get(id);
      if (!current.needsYou) {
        this.leave(id);
      } else if (this.isEntry(previous, current)) {
        if (this.delivered.delete(id)) this.toClose.add(id);
        if (!initial) this.pending.set(id, now + SETTLE_MS);
      }
    }
    for (const id of this.seen.keys()) {
      if (!next.has(id)) this.leave(id);
    }
    this.seen = next;
  }

  /** Ids whose settle window has elapsed. Each id is returned once per entry into needs-you. */
  due(now: number): string[] {
    const ready = [...this.pending].filter(([, fireAt]) => fireAt <= now).map(([id]) => id);
    for (const id of ready) {
      this.pending.delete(id);
      this.delivered.add(id);
    }
    return ready;
  }

  /** Ids of delivered notifications that should now be closed. Drains on read. */
  closeIds(): string[] {
    const ids = [...this.toClose];
    this.toClose.clear();
    return ids;
  }

  private isEntry(previous: Seen | undefined, current: Seen) {
    return (
      previous === undefined ||
      !previous.rawNeedsYou ||
      previous.needsYouSince !== current.needsYouSince
    );
  }

  private leave(id: string) {
    this.pending.delete(id);
    if (this.delivered.delete(id)) this.toClose.add(id);
  }
}
