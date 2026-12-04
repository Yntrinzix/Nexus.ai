import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseSaved, type SavedSession } from './saved';

export const readSaved = (file: string): SavedSession[] => {
  try {
    return parseSaved(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
};

/** tmp + rename in the same directory, so a crash never leaves half a file. */
export const writeSaved = (file: string, list: readonly SavedSession[]): void => {
  // A fresh install or a custom NEXUS_HOME may not have the folder yet.
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
};
