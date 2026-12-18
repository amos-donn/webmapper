import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles.css';
import './styles-pass33.css';
import './styles-refine.css';
import App from './App';

// The main stylesheet loads without blocking first paint. Keep the inline
// boot shell visible until the stylesheet is applied, then mount the app.
function waitForStyles(): Promise<void> {
  const root = document.documentElement;
  if (root.dataset.wmCss) return Promise.resolve();
  const link = document.getElementById('wm-main-css') as HTMLLinkElement | null;
  if (!link) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    link.addEventListener('load', finish, { once: true });
    link.addEventListener('error', finish, { once: true });
    window.setTimeout(finish, 4000);
  });
}

void waitForStyles().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
