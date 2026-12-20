import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './fonts.css';
import './styles.css';
import './styles-pass33.css';
import './styles-refine.css';
import App from './App';

// Brief pressed feedback for every button, including touch and keyboard activation.
const PRESS_SELECTOR = 'button, [role="button"], .full-page-action, .site-dialog-btn, .interact-icon-btn';
const pressTimers = new WeakMap<HTMLElement, number>();

function pressable(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest<HTMLElement>(PRESS_SELECTOR);
  if (!el) return null;
  if (el instanceof HTMLButtonElement && el.disabled) return null;
  if (el.getAttribute('aria-disabled') === 'true') return null;
  return el;
}

function clearPressTimer(el: HTMLElement) {
  const timer = pressTimers.get(el);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    pressTimers.delete(el);
  }
}

function startPress(el: HTMLElement | null) {
  if (!el) return;
  clearPressTimer(el);
  el.classList.add('is-pressed');
  pressTimers.set(
    el,
    window.setTimeout(() => {
      el.classList.remove('is-pressed');
      pressTimers.delete(el);
    }, 420),
  );
}

function endPress(el: HTMLElement | null) {
  if (!el) return;
  clearPressTimer(el);
  pressTimers.set(
    el,
    window.setTimeout(() => {
      el.classList.remove('is-pressed');
      pressTimers.delete(el);
    }, 90),
  );
}

let pressFeedbackInstalled = false;
function installPressFeedback() {
  if (pressFeedbackInstalled) return;
  pressFeedbackInstalled = true;
  document.addEventListener('pointerdown', (event) => startPress(pressable(event.target)), { passive: true });
  document.addEventListener('pointerup', (event) => endPress(pressable(event.target)), { passive: true });
  document.addEventListener('pointercancel', (event) => endPress(pressable(event.target)), { passive: true });
  // Capture phase: some views stop keydown propagation, but keyboard presses still need feedback.
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.repeat || (event.key !== ' ' && event.key !== 'Enter')) return;
      startPress(pressable(event.target));
    },
    true,
  );
  document.addEventListener(
    'keyup',
    (event) => {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      endPress(pressable(event.target));
    },
    true,
  );
  document.addEventListener('focusout', (event) => endPress(pressable(event.target)), true);
}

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
  // Button press feedback is not needed to draw the first screen; attach it
  // after the first painted frame so startup work stays minimal.
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(installPressFeedback);
  });
});
