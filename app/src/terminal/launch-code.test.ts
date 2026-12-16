import { describe, expect, it } from 'vitest';
import { LAUNCH_CODE } from './commands';
import { type OwnedLaunch, withLaunchCode } from './owned-launch';

const ID = '125ef8fc-afd7-487f-8a01-d9c8e09ab86c';
const ok = (env: Record<string, string>): Extract<OwnedLaunch, { ok: true }> => ({
  ok: true,
  command: 'copilot',
  cwd: '/proj',
  launch: "copilot -i 'p'",
  env,
});

describe('withLaunchCode', () => {
  it('AC13: a branch or continue launch gets a fresh one-time NEXUS_LAUNCH code the hook accepts', () => {
    const a = withLaunchCode(ok({ NEXUS_PREVIOUS_SESSION: ID, NEXUS_LINK_KIND: 'branch' }));
    const b = withLaunchCode(ok({ NEXUS_PREVIOUS_SESSION: ID }));
    expect(a.env.NEXUS_LAUNCH).toMatch(LAUNCH_CODE);
    expect(b.env.NEXUS_LAUNCH).toMatch(LAUNCH_CODE);
    expect(a.env.NEXUS_LAUNCH).not.toBe(b.env.NEXUS_LAUNCH);
    expect(a.env.NEXUS_PREVIOUS_SESSION).toBe(ID);
  });

  it('AC13: the code is made by the app, so a code already in env is replaced', () => {
    const forged = 'f'.repeat(16);
    const r = withLaunchCode(ok({ NEXUS_PREVIOUS_SESSION: ID, NEXUS_LAUNCH: forged }));
    expect(r.env.NEXUS_LAUNCH).not.toBe(forged);
  });

  it('AC13: a launch with no parent link (overlord, fresh) gets no code', () => {
    const r = withLaunchCode(ok({ NEXUS_ROLE: 'overlord:abc' }));
    expect(r.env).not.toHaveProperty('NEXUS_LAUNCH');
  });
});
