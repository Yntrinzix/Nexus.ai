import { describe, expect, it } from 'vitest';
import { BOARD_RATIO, layout } from './layout';

describe('AC-T5 layout', () => {
  it('AC-T5.1 ratio constant is 0.6 and drives the split', () => {
    expect(BOARD_RATIO).toBe(0.6);
    expect(layout(1000, 500, true).board.width).toBe(Math.floor(1000 * BOARD_RATIO));
  });
  it('AC-T5.2 visible: 60/40 split with floor arithmetic and no gap', () => {
    const l = layout(1001, 700, true);
    expect(l.board).toEqual({ x: 0, y: 0, width: 600, height: 700 });
    expect(l.terminal).toEqual({ x: 600, y: 0, width: 401, height: 700 });
  });
  it('AC-T5.3 hidden: board takes the full width, no terminal', () => {
    const l = layout(1000, 700, false);
    expect(l.board).toEqual({ x: 0, y: 0, width: 1000, height: 700 });
    expect(l.terminal).toBeNull();
  });
  it('AC-T5.4 widths always sum to W and are integers', () => {
    for (let w = 0; w < 2000; w += 37) {
      const l = layout(w, 500, true);
      expect(l.board.width + (l.terminal?.width ?? 0)).toBe(w);
      expect(Number.isInteger(l.board.width)).toBe(true);
    }
  });
  it('AC-T5.5 tiny windows never produce negative bounds', () => {
    for (const [w = 0, h = 0] of [
      [0, 0],
      [1, 1],
      [399, 100],
      [10, 5],
    ])
      for (const vis of [true, false]) {
        const l = layout(w, h, vis);
        for (const b of [l.board, l.terminal]) {
          if (!b) continue;
          expect(b.x).toBeGreaterThanOrEqual(0);
          expect(b.y).toBeGreaterThanOrEqual(0);
          expect(b.width).toBeGreaterThanOrEqual(0);
          expect(b.height).toBeGreaterThanOrEqual(0);
        }
      }
  });
});
