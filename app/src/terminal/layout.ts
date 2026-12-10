export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Layout {
  board: Bounds;
  terminal: Bounds | null;
}
export const BOARD_RATIO = 0.6;

export const layout = (width: number, height: number, terminalVisible: boolean): Layout => {
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  if (!terminalVisible) return { board: { x: 0, y: 0, width: w, height: h }, terminal: null };
  const boardWidth = Math.floor(w * BOARD_RATIO);
  return {
    board: { x: 0, y: 0, width: boardWidth, height: h },
    terminal: { x: boardWidth, y: 0, width: w - boardWidth, height: h },
  };
};
