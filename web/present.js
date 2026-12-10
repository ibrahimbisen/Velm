// Presentation mode: the board's frames as slides — the desktop's (`vellum-app` `actions.rs`
// `toggle_presenting`, `advance_slide`, `show_slide`; keys in `app.rs`).
//
// - **The deck is the frames**, in their running order (`velm_present_deck`, the desktop's sort:
//   a frame's place, then paint order; a frame with no place after every frame with one).
// - **A slide is the frame's own rectangle** fitted to the whole canvas (`velm_present_show`),
//   so a sticky hanging over the edge does not change what the slide is.
// - **Keys:** → ↓ Space Page Down — next; ← ↑ Page Up — back; Home / End — first / last;
//   Esc — leave. Stepping stops at either end, as every presentation tool does.
// - **Nothing else on screen.** Every island stands down while presenting, the board tab's
//   strip too (the shell hides it on `velm:presentation`), and the host is told so it can hide
//   its own chrome or go full screen; it ends the presentation with `velm:end-presentation`.
//   A page with no host above it asks the browser for full screen itself.
//
// The deck is read when the presentation starts and each slide's rectangle when it is shown, so
// a frame moved by a sync mid-presentation is shown where it now is; one deleted is skipped.

import { el } from './export.js';

const STYLE_ID = 'velm-present-style';
const CSS = `
html[data-velm-presenting] body > *:not(canvas):not(.velm-present) { visibility: hidden !important; }
html[data-velm-presenting] #canvas { visibility: visible !important; }
.velm-present {
  position: fixed; inset: 0; width: 100%; height: 100%; max-width: none; max-height: none;
  margin: 0; padding: 0; border: 0; background: transparent; color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  outline: none; overflow: hidden;
}
.velm-present::backdrop { background: transparent; }
.velm-present-hud {
  position: absolute; left: 50%; bottom: max(var(--velm-inset), env(safe-area-inset-bottom));
  transform: translateX(-50%);
  display: flex; align-items: center; gap: var(--velm-island-gap); padding: var(--velm-island-pad);
  border-radius: var(--velm-radius-lg); background: var(--velm-float);
  box-shadow: 0 0 0 1px var(--velm-edge), var(--velm-shadow-float);
  opacity: 0; transition: opacity var(--velm-duration) var(--velm-ease-out);
}
.velm-present[data-hud] .velm-present-hud, .velm-present-hud:focus-within { opacity: 1; }
.velm-present-btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: var(--velm-control); height: var(--velm-control); padding: 0 var(--velm-space-2);
  border: 0; border-radius: var(--velm-radius-sm); background: none; color: var(--velm-text);
  font: inherit; cursor: default;
}
@media (hover: hover) { .velm-present-btn:hover:not(:disabled) { background: var(--velm-hover); } }
.velm-present-btn:active:not(:disabled) { background: var(--velm-pressed); }
.velm-present-btn:disabled { color: var(--velm-text-dim); }
.velm-present-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; }
.velm-present-count { min-width: 5ch; text-align: center; color: var(--velm-text-secondary); font-variant-numeric: tabular-nums; }
.velm-present-title { max-width: 32ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--velm-text-secondary); }
@media (prefers-reduced-motion: reduce) { .velm-present-hud { transition: none; } }
`;

/** The desktop's sentence for a board with no frames (`toggle_presenting`). */
export const NO_FRAMES =
  'Presentation mode shows a board’s frames. This board has none — draw one with the frame tool (F).';

/** How long the slide controls stay up after the pointer last moved. */
const HUD_MS = 2200;

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).append(style);
}

/** `velm_present_deck`'s answer as slides, or `null` for `"busy"` / `"none"` / garbage. */
export function readDeck(text) {
  if (typeof text !== 'string' || !text.startsWith('[')) return null;
  try {
    const rows = JSON.parse(text);
    if (!Array.isArray(rows)) return null;
    return rows
      .filter((row) => row && Number.isFinite(row.scene))
      .map((row) => ({ scene: row.scene, item: String(row.item || ''), title: String(row.title || '') }));
  } catch {
    return null;
  }
}

/** The slide `delta` steps from `current` in a deck of `length`: stops at either end, never wraps. */
export function stepSlide(current, delta, length) {
  if (length <= 0) return 0;
  const from = Math.min(Math.max(0, current), length - 1);
  return Math.min(Math.max(0, from + delta), length - 1);
}

/** What a key does while presenting: a step (±1, ±Infinity for Home/End), `'leave'`, or `null`. */
export function keyAction(event) {
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
    case 'PageDown':
    case ' ':
    case 'Spacebar':
      return event.shiftKey && (event.key === ' ' || event.key === 'Spacebar') ? -1 : 1;
    case 'ArrowLeft':
    case 'ArrowUp':
    case 'PageUp':
    case 'Backspace':
      return -1;
    case 'Home':
      return -Infinity;
    case 'End':
      return Infinity;
    case 'Escape':
      return 'leave';
    default:
      return null;
  }
}

/** A promise that settles after `ms`. */
const wait = (win, ms) => new Promise((resolve) => win.setTimeout(resolve, ms));

/**
 * Mount presentation mode for a board. Answers `{ start(), stop(), toggle(), get active,
 * get slide, get deck }`, or `null` when the module cannot present.
 *
 * `tell(active)` is how the page above hears of it (a board tab posts `velm:presentation`);
 * `say(text)` shows a passing sentence; `fullscreen` asks the browser for full screen on a page
 * with no host (a host decides that itself).
 */
export function mountPresentation(mod, { doc = document, win = window, tell = null, say = null, fullscreen = false } = {}) {
  if (!mod || typeof mod.velm_present_deck !== 'function' || typeof mod.velm_present_show !== 'function') return null;
  ensureStyle(doc);

  const state = { active: false, deck: [], slide: 0, dialog: null, hudTimer: 0, enteredFullscreen: false, starting: false };
  let counter = null;
  let title = null;
  let prev = null;
  let next = null;

  const readDeckNow = async () => {
    for (let tries = 0; tries < 120; tries += 1) {
      let text;
      try {
        text = mod.velm_present_deck();
      } catch (error) {
        console.error(error);
        return null;
      }
      if (text === 'none') return null;
      const deck = readDeck(text);
      if (deck) return deck;
      await wait(win, 16);
    }
    return null;
  };

  const drawHud = () => {
    if (!counter) return;
    const length = state.deck.length;
    counter.textContent = length ? `${state.slide + 1} / ${length}` : '';
    const slide = state.deck[state.slide];
    title.textContent = slide && slide.title ? slide.title : '';
    title.hidden = !title.textContent;
    prev.disabled = state.slide <= 0;
    next.disabled = state.slide >= length - 1;
  };

  /** Put slide `index` on screen; a frame that has gone is dropped from the deck. */
  const show = async (index) => {
    if (!state.active || !state.deck.length) return;
    state.slide = stepSlide(index, 0, state.deck.length);
    for (let tries = 0; tries < 120 && state.active; tries += 1) {
      const slide = state.deck[state.slide];
      if (!slide) return;
      let answer;
      try {
        answer = mod.velm_present_show(slide.scene);
      } catch (error) {
        console.error(error);
        return;
      }
      if (answer === 'ok') break;
      if (answer === 'missing') {
        state.deck.splice(state.slide, 1);
        if (!state.deck.length) {
          stop();
          if (say) say(NO_FRAMES);
          return;
        }
        state.slide = stepSlide(state.slide, 0, state.deck.length);
        continue;
      }
      if (answer !== 'busy') return;
      await wait(win, 16);
    }
    drawHud();
  };

  const step = (delta) => {
    if (!state.active) return;
    const target = delta === Infinity ? state.deck.length - 1 : delta === -Infinity ? 0 : stepSlide(state.slide, delta, state.deck.length);
    if (target === state.slide) return;
    void show(target);
  };

  const pokeHud = () => {
    if (!state.dialog) return;
    state.dialog.dataset.hud = '';
    win.clearTimeout(state.hudTimer);
    state.hudTimer = win.setTimeout(() => {
      if (state.dialog) delete state.dialog.dataset.hud;
    }, HUD_MS);
  };

  const onResize = () => {
    if (state.active) void show(state.slide);
  };

  const onKey = (event) => {
    if (!state.active) return;
    const action = keyAction(event);
    if (action === null) return;
    // A button of the HUD takes Space and Enter as a press of itself.
    if ((event.key === ' ' || event.key === 'Enter') && event.target && event.target.tagName === 'BUTTON') return;
    event.preventDefault();
    event.stopPropagation();
    if (action === 'leave') stop();
    else step(action);
  };

  const build = () => {
    const dialog = el(doc, 'dialog', 'velm-present');
    dialog.setAttribute('aria-label', 'Presentation');
    dialog.tabIndex = -1;
    const hud = el(doc, 'div', 'velm-present-hud');
    hud.setAttribute('role', 'toolbar');
    hud.setAttribute('aria-label', 'Slides');
    prev = el(doc, 'button', 'velm-present-btn', '←');
    prev.type = 'button';
    prev.setAttribute('aria-label', 'Previous slide');
    prev.title = 'Previous slide (←)';
    prev.addEventListener('click', () => step(-1));
    counter = el(doc, 'span', 'velm-present-count');
    counter.setAttribute('aria-live', 'polite');
    next = el(doc, 'button', 'velm-present-btn', '→');
    next.type = 'button';
    next.setAttribute('aria-label', 'Next slide');
    next.title = 'Next slide (→)';
    next.addEventListener('click', () => step(1));
    title = el(doc, 'span', 'velm-present-title');
    const leave = el(doc, 'button', 'velm-present-btn', 'Exit');
    leave.type = 'button';
    leave.title = 'Leave presentation (Esc)';
    leave.addEventListener('click', () => stop());
    hud.append(prev, counter, next, title, leave);
    dialog.append(hud);
    // The dialog's own `cancel` is Escape: leave, rather than let the browser close it alone.
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      stop();
    });
    dialog.addEventListener('keydown', onKey);
    dialog.addEventListener('pointermove', pokeHud);
    dialog.addEventListener('pointerdown', pokeHud);
    return dialog;
  };

  async function start() {
    if (state.active || state.starting) return false;
    state.starting = true;
    try {
      const deck = await readDeckNow();
      if (!deck || !deck.length) {
        if (say) say(NO_FRAMES);
        return false;
      }
      state.deck = deck;
      state.slide = 0;
      state.active = true;
      doc.documentElement.setAttribute('data-velm-presenting', '');
      state.dialog = build();
      doc.body.append(state.dialog);
      try {
        state.dialog.showModal();
      } catch {
        state.dialog.setAttribute('open', '');
      }
      state.dialog.focus({ preventScroll: true });
      win.addEventListener('resize', onResize);
      if (fullscreen && doc.fullscreenEnabled && !doc.fullscreenElement && doc.documentElement.requestFullscreen) {
        try {
          await doc.documentElement.requestFullscreen();
          state.enteredFullscreen = true;
        } catch {
          // Refused (no gesture, a policy): the presentation still fills the page.
        }
      }
      if (tell) tell(true);
      await show(0);
      pokeHud();
      return true;
    } finally {
      state.starting = false;
    }
  }

  function stop() {
    if (!state.active) return;
    state.active = false;
    state.deck = [];
    win.removeEventListener('resize', onResize);
    win.clearTimeout(state.hudTimer);
    doc.documentElement.removeAttribute('data-velm-presenting');
    if (state.dialog) {
      try {
        if (state.dialog.open) state.dialog.close();
      } catch {
        /* closed already */
      }
      state.dialog.remove();
      state.dialog = null;
    }
    counter = title = prev = next = null;
    if (state.enteredFullscreen && doc.fullscreenElement && doc.exitFullscreen) {
      doc.exitFullscreen().catch(() => {});
    }
    state.enteredFullscreen = false;
    if (tell) tell(false);
  }

  // Leaving the browser's full screen with its own key (Esc in Safari and Chrome) ends the
  // presentation too: what is left would be a board with every island hidden.
  doc.addEventListener('fullscreenchange', () => {
    if (state.active && state.enteredFullscreen && !doc.fullscreenElement) stop();
  });

  return {
    start,
    stop,
    async toggle() {
      if (state.active) {
        stop();
        return false;
      }
      return start();
    },
    step,
    get active() { return state.active; },
    get slide() { return state.slide; },
    get deck() { return state.deck.map((slide) => ({ ...slide })); },
  };
}
