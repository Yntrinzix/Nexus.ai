import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_SAVED, parseSaved, removeSaved, type SavedSession, upsertSaved } from './saved';
import { readSaved, writeSaved } from './saved-file';

const entry = (id: string, extra: Partial<SavedSession> = {}): SavedSession => ({
  id,
  title: `Title ${id}`,
  agent: 'cortex',
  cwd: '/p',
  repo: 'p',
  command: `cd /p && cortex --resume ${id}`,
  savedAt: '2026-12-04T00:00:00.000Z',
  ...extra,
});

const dir = () => mkdtempSync(path.join(tmpdir(), 'nexus-saved-'));

describe('parseSaved', () => {
  it.each(['', '{', 'null', '{"a":1}', '"x"'])('%j → []', (raw) => {
    expect(parseSaved(raw)).toEqual([]);
  });

  it('drops entries without an id or command, and later duplicates', () => {
    const raw = JSON.stringify([
      entry('a'),
      { id: 'b' },
      { command: 'x' },
      42,
      entry('a', { title: 'dup' }),
      entry('c'),
    ]);
    expect(parseSaved(raw).map((saved) => [saved.id, saved.title])).toEqual([
      ['a', 'Title a'],
      ['c', 'Title c'],
    ]);
  });

  it('blanks non-string fields instead of keeping them', () => {
    const [saved] = parseSaved(JSON.stringify([{ ...entry('a'), title: 7, cwd: null }]));
    expect(saved).toMatchObject({ title: '', cwd: '' });
  });
});

describe('upsertSaved / removeSaved', () => {
  it('saving again keeps one entry, with the new title, at the top', () => {
    const list = upsertSaved(upsertSaved([], entry('a')), entry('b'));
    const next = upsertSaved(list, entry('a', { title: 'Renamed' }));
    expect(next.map((saved) => [saved.id, saved.title])).toEqual([
      ['a', 'Renamed'],
      ['b', 'Title b'],
    ]);
  });

  it(`keeps at most ${MAX_SAVED}, dropping the oldest`, () => {
    const full = Array.from({ length: MAX_SAVED }, (_, i) => entry(`s${i}`));
    const next = upsertSaved(full, entry('new'));
    expect(next).toHaveLength(MAX_SAVED);
    expect(next[0]?.id).toBe('new');
    expect(next.some((saved) => saved.id === `s${MAX_SAVED - 1}`)).toBe(false);
  });

  it('removing an unknown id changes nothing', () => {
    const list = [entry('a')];
    expect(removeSaved(list, 'zzz')).toEqual(list);
    expect(removeSaved(list, 'a')).toEqual([]);
  });
});

describe('readSaved / writeSaved', () => {
  it('a missing file reads as []', () => {
    expect(readSaved(path.join(dir(), 'nope.json'))).toEqual([]);
  });

  it('a corrupt file reads as []', () => {
    const file = path.join(dir(), 'saved.json');
    writeFileSync(file, '{not json');
    expect(readSaved(file)).toEqual([]);
  });

  it('round-trips, is private (0600) and leaves no tmp file', () => {
    const folder = dir();
    const file = path.join(folder, 'saved.json');
    writeSaved(file, [entry('a')]);
    expect(readSaved(file)).toEqual([entry('a')]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder)).toEqual(['saved.json']);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(1);
  });

  it('creates a missing folder on the first save', () => {
    const file = path.join(dir(), 'fresh', 'saved.json');
    writeSaved(file, [entry('a')]);
    expect(readSaved(file)).toEqual([entry('a')]);
  });

  it('a failed write throws and leaves no tmp file behind', () => {
    const folder = dir();
    const blocker = path.join(folder, 'file');
    writeFileSync(blocker, '');
    expect(() => writeSaved(path.join(blocker, 'saved.json'), [])).toThrow();
    expect(readdirSync(folder)).toEqual(['file']);
  });
});
