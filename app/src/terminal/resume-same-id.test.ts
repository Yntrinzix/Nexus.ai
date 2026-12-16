import { describe, expect, it } from 'vitest';
import { resolveResume } from './resume';
import type { SpawnFs } from './spawn-policy';

const fs: SpawnFs = {
  realpathSync: (p) => p,
  statSync: () => ({ isDirectory: () => true }),
};

describe('Transfer resumes the same session id (guards, expected to pass today)', () => {
  const ID = '125ef8fc-afd7-487f-8a01-d9c8e09ab86c';

  it.each(['cortex', 'copilot'])(
    'AC13: %s launch is `<agent> --resume <same id>` with no fork or skip flags',
    (agent) => {
      const r = resolveResume(agent, ID, '/proj', fs);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.launch).toMatch(new RegExp(`^${agent} --resume[= ]'${ID}'$`));
      expect(r.launch).not.toMatch(/--fork|--yolo|--bypass|--new|--session-id/);
    },
  );
});
