import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import legacyStyles from 'virtual:feast-legacy-css';
import { App } from './app/App';
import { registerServiceWorker } from './services/serviceWorker';

if (!document.getElementById('feast-legacy-styles')) {
  const style = document.createElement('style');
  style.id = 'feast-legacy-styles';
  style.textContent = legacyStyles;
  document.head.append(style);
}

const root = document.getElementById('root');
if (!root) throw new Error('React root element was not found.');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

registerServiceWorker();
