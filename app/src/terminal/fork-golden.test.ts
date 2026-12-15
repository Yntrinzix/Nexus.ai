import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { branchCommand, continueCommand, worktreeSlug } from './commands';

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
  const nolaunch = (command: string | null) => command?.replace(/NEXUS_LAUNCH=[0-9a-f]{16} /, ''); // random per launch
  it.each(golden)('matches the CLI for $agent "$title"', (c) => {
    expect(nolaunch(branchCommand(c.agent, c.cwd, c.id, c.title, c.at, c.name))).toBe(c.branch);
    expect(nolaunch(branchCommand(c.agent, c.cwd, c.id, c.title, c.at, c.name, false))).toBe(
      c.branchHere,
    );
    expect(nolaunch(continueCommand(c.agent, c.cwd, c.id, c.title))).toBe(c.continue);
  });
});

const SID = 'c1a0f77c-3d41-420e-8dfa-ee39197d8efc';
const LONG = 'Read and follow ~/.ai/docs/Nexus/[redacted].md (handover from Archon)';

// Same cases as tests/test_worktree.py Slug, so the button and chat name worktrees alike.
describe('worktreeSlug', () => {
  it.each([
    ['Nexus Enhancement (branch 2)', SID, 'nexus-enhancement-branch-2'],
    ['((( )))', 'ABCDEF12-0000', 'abcdef12'],
    ['((( ))) (branch 2)', SID, 'branch-2'],
    ['Fix (branch 2) parser', SID, 'fix-branch-2-parser'],
    [`${LONG} (branch 1)`, SID, 'read-and-follow-ai-docs-nexus-r-branch-1'],
    [`${LONG} (branch 13)`, SID, 'read-and-follow-ai-docs-nexus-branch-13'],
    [`${LONG} (branch 999)`, SID, 'read-and-follow-ai-docs-nexus-branch-999'],
    ['x'.repeat(80), SID, 'x'.repeat(40)],
  ])('%j → %s', (name, parent, want) => {
    expect(worktreeSlug(name, parent)).toBe(want);
  });

  // Risk: a long title cuts off "-branch-N", so every branch of a session gets the same name.
  it('long titles stay within 40 characters and keep distinct numbers', () => {
    const slugs = [1, 2, 3].map((n) => worktreeSlug(`${LONG} (branch ${n})`, SID));
    expect(new Set(slugs).size).toBe(3);
    for (const slug of slugs) expect(slug).toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/);
  });
});
