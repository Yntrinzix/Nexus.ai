interface Steps {
  create(): Promise<void>;
  attach(): void;
  kill(): Promise<void>;
}

/** Create then attach; on any failure kill the half-made session so no orphan is left behind. */
export async function createAndAttach(steps: Steps): Promise<'opened' | 'error'> {
  try {
    await steps.create();
    steps.attach();
    return 'opened';
  } catch {
    try {
      await steps.kill();
    } catch {
      // best effort
    }
    return 'error';
  }
}
