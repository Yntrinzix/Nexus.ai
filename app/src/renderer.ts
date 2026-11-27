import type { NexusApi } from './preload';

declare global {
  interface Window {
    nexus?: NexusApi;
  }
}

const status = document.getElementById('status');
if (status) {
  status.textContent = `Bridge: ${window.nexus?.spike ? 'ok' : 'missing'}`;
}

document.getElementById('focus')?.addEventListener('click', () => {
  void window.nexus?.focusTarget();
});
