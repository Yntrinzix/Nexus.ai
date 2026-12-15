import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  branchCommand,
  branchPrompt,
  continueCommand,
  continuePrompt,
  OPEN_SCRIPT,
  openTerminalWindow,
  overlordCommand,
  overlordPrompt,
  resumeCommandIn,
  shellQuote,
} from './open-window';

const ID = '125ef8fc-afd7-487f-8a01-d9c8e09ab86c';

/** What a real shell receives for each word, so quoting is checked by sh itself. */
const words = (command: string) =>
  execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${command.replace(/^cd /, '')}`], {
    encoding: 'utf8',
  });

describe('open-window', () => {
  // Risk: a session title or folder name turns into a shell command.
  it('single-quotes hostile titles and folders so sh sees them as plain words', () => {
    const hostile = `x'; touch /tmp/pwned; echo '$(id) \`id\``;
    expect(
      execFileSync('/bin/sh', ['-c', `printf %s ${shellQuote(hostile)}`], { encoding: 'utf8' }),
    ).toBe(hostile);
    const command = continueCommand('cortex', "/tmp/it's here", ID, hostile) ?? '';
    expect(command).toMatch(
      /^cd '\/tmp\/it'\\''s here' && NEXUS_LAUNCH=[0-9a-f]{16} NEXUS_PREVIOUS_SESSION='[^']+' NEXUS_SESSION_TITLE='/,
    );
    expect(words(command.split(' && ')[0] ?? '')).toBe("/tmp/it's here\n");
  });

  it('AC1: every continuation and branch carries its own one-time launch code', () => {
    const code = (c: string | null) => /NEXUS_LAUNCH=([0-9a-f]{16}) /.exec(c ?? '')?.[1];
    const codes = [
      continueCommand('copilot', '/r', ID, 'A'),
      continueCommand('copilot', '/r', ID, 'A'),
      branchCommand('copilot', '/r', ID, 'A', '2026-11-30T03:40:00.000Z', 'A (branch 1)'),
      branchCommand('copilot', '/r', ID, 'A', '2026-11-30T03:40:00.000Z', 'A (branch 1)'),
    ].map(code);
    expect(codes.every(Boolean)).toBe(true);
    expect(new Set(codes).size).toBe(4);
  });

  it('builds the continuation for each agent, naming the parent and how to read it', () => {
    expect(continueCommand('copilot', '/r', ID, '')).toContain(" copilot -i '");
    expect(continueCommand('cortex', '/r', ID, 'Auth mock')).toContain(
      "NEXUS_SESSION_TITLE='Auth mock (cont.)' cortex '",
    );
    expect(continueCommand('cortex', '/r', ID, '')).toContain(
      "NEXUS_SESSION_TITLE='125ef8fc (cont.)'",
    );
    expect(continuePrompt('cortex', ID, 'Auth')).toContain(
      `cortex conversations transcript --output=json ${ID}`,
    );
    expect(continuePrompt('copilot', ID, '')).toContain(`Copilot session id is ${ID}`);
  });

  it.each([
    ['bad id', 'cortex', '/r', '../x'],
    ['unknown agent', 'kiro', '/r', ID],
    ['no folder', 'cortex', '', ID],
  ])('refuses a %s', (_name, agent, cwd, id) => {
    expect(continueCommand(agent, cwd, id, '')).toBeNull();
    expect(resumeCommandIn(agent, cwd, id)).toBeNull();
  });

  it('reopens closed sessions with each agent’s resume syntax', () => {
    expect(resumeCommandIn('cortex', '/r', ID)).toBe(`cd '/r' && cortex --resume '${ID}'`);
    expect(resumeCommandIn('copilot', '/r', ID)).toBe(`cd '/r' && copilot --resume='${ID}'`);
  });

  it('passes the command as an argument, never inside the script, and maps failures', async () => {
    const run = vi.fn(async () => ({ code: 0, stderr: '' }));
    expect(await openTerminalWindow('echo hi', run)).toBe('opened');
    expect(run).toHaveBeenCalledWith(OPEN_SCRIPT, ['echo hi']);
    expect(OPEN_SCRIPT).not.toContain('echo hi');
    expect(
      await openTerminalWindow('x', async () => ({ code: 1, stderr: 'Not authorised (-1743)' })),
    ).toBe('denied');
    expect(await openTerminalWindow('x', async () => ({ code: 1, stderr: 'boom' }))).toBe('error');
  });
});

describe('branch command', () => {
  const AT = '2026-11-30T03:40:00.000Z';

  it('starts the same agent marked as a branch, pinned to the branch moment, with lazy recall', () => {
    const command =
      branchCommand('cortex', '/r', ID, 'Auth mock', AT, 'Auth mock (branch 2)') ?? '';
    expect(command).toContain(
      `NEXUS_PREVIOUS_SESSION='${ID}' NEXUS_LINK_KIND=branch NEXUS_SESSION_TITLE='Auth mock (branch 2)' cortex '`,
    );
    const prompt = branchPrompt('cortex', ID, 'Auth mock', AT);
    expect(prompt).toContain(`python3 ~/.nexus/bin/recall.py index cortex ${ID} --before ${AT}`);
    expect(prompt).toContain('search cortex');
    expect(prompt).toContain('NOT loaded');
    expect(prompt).toContain('say so instead of guessing');
    expect(prompt).toContain('Never load the whole parent transcript');
  });

  it.each([
    ['bad time', 'cortex', '/r', ID, 'soon'],
    ['bad id', 'cortex', '/r', '../x', AT],
    ['unknown agent', 'kiro', '/r', ID, AT],
    ['no folder', 'copilot', '', ID, AT],
  ])('refuses a %s', (_name, agent, cwd, id, at) => {
    expect(branchCommand(agent, cwd, id, '', at, 'x')).toBeNull();
  });
});

describe('overlord command (AC71, AC72)', () => {
  const prompt = overlordPrompt(
    '/Users/me/.ai/Briefs/2026-12-01.brief.json',
    '/Users/me/.nexus/sessions',
  );

  // The launcher ends with `--allowed-tools … "$@"`; without `--` that list swallowed the prompt and Overlord
  // started with no message at all (seen live 2026-12-02: "Initial message: none")
  it('AC71: opens exactly cd ~ && NEXUS_ROLE=overlord:<code> ~/.ai/harness/bin/overlord -- <prompt>', () => {
    expect(overlordCommand('hello', 'c0ffee1234')).toBe(
      "cd ~ && NEXUS_ROLE=overlord:c0ffee1234 ~/.ai/harness/bin/overlord -- 'hello'",
    );
    expect(overlordCommand(prompt, 'abcdef0123456789')).toBe(
      `cd ~ && NEXUS_ROLE=overlord:abcdef0123456789 ~/.ai/harness/bin/overlord -- ${shellQuote(prompt)}`,
    );
  });

  it('AC71: a launch code that is not plain hex is refused', () => {
    for (const code of ['', 'xyz', 'c0ffee; rm -rf ~', 'C0FFEE1234', 'abc']) {
      expect(overlordCommand('p', code)).toBeNull();
    }
  });

  it('AC71: shell metacharacters in the paths stay one plain word', () => {
    const hostile = overlordPrompt("/tmp/it's $(id)/b.json", '/tmp/`id`; rm -rf x');
    const command = overlordCommand(hostile, 'c0ffee1234') ?? '';
    const argument = command.slice(command.indexOf('bin/overlord -- ') + 'bin/overlord -- '.length);
    expect(execFileSync('/bin/sh', ['-c', `printf %s ${argument}`], { encoding: 'utf8' })).toBe(
      hostile,
    );
  });

  it('AC72: the prompt names the brief and sessions dir, review order, and asks before writing', () => {
    expect(prompt).toContain('/Users/me/.ai/Briefs/2026-12-01.brief.json');
    expect(prompt).toContain('/Users/me/.nexus/sessions');
    expect(prompt).toContain('~/.nexus/bin/nexus-status');
    expect(prompt.indexOf('Worth a look')).toBeGreaterThan(-1);
    expect(prompt.indexOf('Worth a look')).toBeLessThan(prompt.indexOf('Needs you'));
    expect(prompt).toMatch(/progress\.md/);
    expect(prompt).toMatch(/ask before writing/i);
    expect(prompt).toMatch(/never push/i);
    expect(prompt.length).toBeLessThanOrEqual(900);
  });
});
