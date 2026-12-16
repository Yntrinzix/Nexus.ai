/** Refresh the pane map before reporting, so the card is already owned when the renderer hears the reply. */
export async function settleResume(
  outcome: 'running' | 'exited',
  refresh: () => Promise<void>,
): Promise<'opened' | 'failed'> {
  try {
    await refresh();
  } catch {
    // a failed refresh must not turn a running resume into a failure
  }
  return outcome === 'running' ? 'opened' : 'failed';
}
