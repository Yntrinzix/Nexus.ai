import { spawn } from 'node-pty';
import type { PtyFactory } from './pty-session';

/** The only place node-pty is imported; everything else takes a PtyFactory. */
export const nodePtyFactory: PtyFactory = (o) => {
  const pty = spawn(o.file, o.args, {
    name: 'xterm-256color',
    cols: o.cols,
    rows: o.rows,
    cwd: o.cwd,
    env: o.env,
  });
  return {
    write: (data) => pty.write(data),
    resize: (cols, rows) => pty.resize(cols, rows),
    kill: () => pty.kill(),
    pause: () => pty.pause(),
    resume: () => pty.resume(),
    onData: (cb) => {
      pty.onData(cb);
    },
    onExit: (cb) => {
      pty.onExit((e) => cb(e.exitCode));
    },
  };
};
