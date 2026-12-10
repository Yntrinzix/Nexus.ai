/** STUB: red phase. */
const notImplemented = (): never => {
  throw new Error('not implemented');
};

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
export const layout = (_width: number, _height: number, _terminalVisible: boolean): Layout =>
  notImplemented();
