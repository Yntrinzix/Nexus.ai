import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { branchCommand, continueCommand } from './commands';

type Case = Record<
  'agent' | 'cwd' | 'id' | 'title' | 'at' | 'name' | 'branch' | 'branchHere' | 'continue',
  string
>;

/** bin/nexus-fork reads the same file, so the buttons and "branch 3" in chat launch identical sessions. */
const golden = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/fork-golden.json', import.meta.url), 'utf8'),
) as Case[];

describe('fork golden fixture', () => {
  // Risk: the CLI and the card buttons drift and branches made from chat lose lazy recall.
  it.each(golden)('matches the CLI for $agent "$title"', (c) => {
    expect(branchCommand(c.agent, c.cwd, c.id, c.title, c.at, c.name)).toBe(c.branch);
    expect(branchCommand(c.agent, c.cwd, c.id, c.title, c.at, c.name, false)).toBe(c.branchHere);
    expect(continueCommand(c.agent, c.cwd, c.id, c.title)).toBe(c.continue);
  });
});
