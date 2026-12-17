import { describe, expect, it } from 'vitest';
import { createInsetApplier } from './inset';

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const harness = () => {
  const live = new Set<string>();
  const pending: Array<{ css: string; done: (key: string) => void }> = [];
  let n = 0;
  const ops = {
    insert: (css: string) => {
      const d = deferred<string>();
      pending.push({ css, done: (k) => d.resolve(k) });
      return d.promise.then((k) => {
        live.add(k);
        return k;
      });
    },
    remove: async (key: string) => {
      live.delete(key);
    },
  };
  const finish = (i: number) => pending[i]?.done(`k${++n}`);
  return { ops, live, pending, finish };
};

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('QA-006 inset applier', () => {
  it('applies one stylesheet and replaces it on a new width', async () => {
    const h = harness();
    const a = createInsetApplier(h.ops);
    const first = a.apply(600);
    await tick();
    h.finish(0);
    await first;
    const second = a.apply(700);
    await tick();
    h.finish(1);
    await second;
    expect(h.live.size).toBe(1);
    expect(h.pending.map((p) => p.css)).toEqual([
      'html{width:600px;overflow-x:hidden;overflow-y:auto}',
      'html{width:700px;overflow-x:hidden;overflow-y:auto}',
    ]);
  });

  it('overlapping applies converge on the latest and leak nothing', async () => {
    const h = harness();
    const a = createInsetApplier(h.ops);
    const p1 = a.apply(600);
    const p2 = a.apply(650);
    const p3 = a.apply(null);
    await tick();
    h.finish(0);
    await Promise.all([p1, p2, p3]);
    expect(h.live.size).toBe(0);
  });

  it('hide while an insert is in flight removes it afterwards', async () => {
    const h = harness();
    const a = createInsetApplier(h.ops);
    const shown = a.apply(600);
    await tick();
    const hidden = a.apply(null);
    h.finish(0);
    await Promise.all([shown, hidden]);
    expect(h.live.size).toBe(0);
  });

  it('forget lets a reloaded board be inset again', async () => {
    const h = harness();
    const a = createInsetApplier(h.ops);
    const first = a.apply(600);
    await tick();
    h.finish(0);
    await first;
    a.forget();
    const again = a.apply(600);
    await tick();
    h.finish(1);
    await again;
    expect(h.pending).toHaveLength(2);
  });
});
