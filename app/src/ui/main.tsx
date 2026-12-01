import { createRoot } from 'react-dom/client';
import type { NexusApi } from '../preload';
import { App } from './App';

declare global {
  interface Window {
    nexus?: NexusApi;
  }
}

const root = document.getElementById('root');
if (root && window.nexus) createRoot(root).render(<App api={window.nexus} />);
