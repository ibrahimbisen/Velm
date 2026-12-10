// The board's states, designed: loading, failed, no WebGPU, empty, and the passing message.
//
// `#velm-status` is the page's one channel for words. The wasm writes its boot steps into it
// (`report()` in `crates/vellum-web/src/lib.rs`: "Asking for a GPU…", "Fetching the board…",
// then "N items · P pixels painted · …ms" or a raw error), `index.html` writes its own
// failures into it, and `tools.js` says passing things through it. Before this file all of
// that was one monospace line in the bottom-left corner — the same small grey badge for
// "loading", "your board is gone" and "N items · 4531 pixels painted".
//
// This file leaves that channel exactly as it is and **reads** it. Every write is classified
// and shown as what it is:
//
//   loading     a quiet spinner in the middle of the board, after a beat so a fast boot
//               never flashes one; "taking longer than usual" and a way out after 15s
//   failed      a card: what happened in a sentence, the raw message folded underneath,
//               Try again and All boards
//   no WebGPU   its own card, because the cure is a different browser, not a retry
//   ready       nothing — the board is the proof. The diagnostic line stays available under
//               `?selftest` and `?debug`, where it is what somebody is looking for
//   empty       a hint over a board with no items, gone at the first touch
//   message     a toast, bottom-centre, for whatever `say()` writes after the board is up.
//               The same words written twice are two messages, and each is shown. A writer
//               saying that something failed sets `data-velm-tone="error"` on the line just
//               before the words (`export.js` `say(doc, words, 'error')`; any other write
//               clears it): that toast wears the danger mark, is read out assertively and
//               stays longer
//
// It also tells the page what it decided — `<html data-velm-boot="…">` and a `velm:status`
// event on `window`, `detail: { phase, code, message }` — so the embed bridge can pass a
// failure to the host app with the same codes the host's own screen uses: `no-webgpu`,
// `unauthorized`, `board-missing`, `velmd-unreachable`, `internal`.
//
// ⚠ **Reading, not owning.** Nothing here writes into `#velm-status`: it is written by three
// other parties, and a fourth writer is how a message gets lost. If this file fails to load,
// the line is still there, still saying everything it said before.

const STYLE_ID = 'velm-status-style';
const LOADING_DELAY_MS = 400;
const SLOW_AFTER_MS = 15000;
const TOAST_MS = 6000;
const ERROR_TOAST_MS = 10000;

const CSS = `
/* The raw line is hidden once something is presenting it, and shown again for a reader who
   asked for diagnostics. */
html[data-velm-boot] #velm-status { display: none; }
html[data-velm-boot][data-velm-debug] #velm-status { display: block; }

.velm-state {
  position: fixed;
  inset: 0;
  /* Under every island, menu and panel (they come later in the page and the menus are
     layered): the loading and empty states are a remark about the board, not a modal. */
  z-index: auto;
  display: grid;
  place-items: center;
  padding: var(--velm-space-6);
  /* The board stays the board: only the card itself takes a pointer. */
  pointer-events: none;
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
}
.velm-state[hidden] { display: none; }

/* ── Loading ── */
.velm-state-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--velm-space-3);
  color: var(--velm-text-muted);
  animation: velm-state-fade var(--velm-duration) var(--velm-ease-out) ${LOADING_DELAY_MS}ms both;
}
/* Open Bot Code's spinner (a track in the strong border, an arc in the ink, 720ms), one step
   larger: it is the only thing on an empty board, and at 20px with a muted arc it read as a smudge. */
.velm-state-spinner {
  width: 24px;
  height: 24px;
  box-sizing: border-box;
  border-radius: var(--velm-radius-pill);
  border: 2px solid var(--velm-border-strong);
  border-top-color: var(--velm-text-secondary);
  animation: velm-state-spin 720ms linear infinite;
}
.velm-state-slow {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--velm-space-3);
  pointer-events: auto;
}
.velm-state-slow[hidden] { display: none; }

/* ── A card: failed, no WebGPU ── */
.velm-state-card {
  box-sizing: border-box;
  width: min(420px, 100%);
  padding: var(--velm-space-6);
  border-radius: var(--velm-radius-lg);
  background: var(--velm-surface);
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-menu);
  pointer-events: auto;
  animation: velm-state-rise var(--velm-duration) var(--velm-ease-out) both;
}
.velm-state-badge {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  margin-bottom: var(--velm-space-4);
  border-radius: var(--velm-radius-md);
  background: var(--velm-danger-soft);
  color: var(--velm-danger-text);
  font-weight: var(--velm-weight-semibold);
  font-size: var(--velm-size-title);
}
.velm-state-card[data-kind='no-webgpu'] .velm-state-badge {
  background: var(--velm-warning-soft);
  color: var(--velm-warning-text);
}
.velm-state-title {
  margin: 0 0 var(--velm-space-2);
  font-size: var(--velm-size-title);
  font-weight: var(--velm-weight-semibold);
  letter-spacing: var(--velm-tracking-tight);
  line-height: 1.3;
}
.velm-state-body {
  margin: 0;
  color: var(--velm-text-secondary);
  -webkit-user-select: text;
  user-select: text;
}
.velm-state-details {
  margin-top: var(--velm-space-4);
  color: var(--velm-text-muted);
  font-size: var(--velm-size-meta);
}
.velm-state-details summary {
  width: max-content;
  border-radius: var(--velm-radius-xs);
  cursor: default;
}
.velm-state-details summary:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; }
.velm-state-details code {
  display: block;
  margin-top: var(--velm-space-2);
  padding: var(--velm-space-2) var(--velm-space-3);
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text-secondary);
  font: var(--velm-size-meta)/1.5 var(--velm-font-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  -webkit-user-select: text;
  user-select: text;
}
.velm-state-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--velm-space-2);
  margin-top: var(--velm-space-6);
}
.velm-state-btn {
  appearance: none;
  -webkit-appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: var(--velm-control);
  padding: 0 var(--velm-space-4);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-hover);
  color: var(--velm-text);
  font: var(--velm-weight-medium) var(--velm-size-body)/1 var(--velm-font-sans);
  text-decoration: none;
  cursor: default;
  transition: background-color var(--velm-duration-fast) var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
}
@media (hover: hover) {
  .velm-state-btn:hover { background: var(--velm-pressed); }
}
/* The accent a step deeper, so white on it is 5.2:1 (AA); the bare accent is 4.0. */
.velm-state-btn[data-primary] { background: var(--velm-accent-fill); color: var(--velm-on-accent); }
@media (hover: hover) {
  .velm-state-btn[data-primary]:hover { background: var(--velm-accent-fill-hover); }
}
.velm-state-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; }

/* ── Empty board ── */
.velm-state:has(.velm-state-card) { z-index: var(--velm-layer-overlay); }
.velm-state-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--velm-space-1);
  /* A clearing in the grid, in the board's own colour, so the dots fade out around the words
     instead of running through them. An ellipse that thins to nothing: a rectangle with a
     halo left a faint dotted outline at the halo's edge, and it is not a card. */
  padding: 56px 120px;
  background: radial-gradient(closest-side, var(--velm-board) 62%,
    color-mix(in srgb, var(--velm-board) 0%, transparent) 100%);
  text-align: center;
  animation: velm-state-fade var(--velm-duration) var(--velm-ease-out) both;
}
.velm-state-empty strong {
  font-size: var(--velm-size-title);
  font-weight: var(--velm-weight-semibold);
  color: var(--velm-text-secondary);
}
.velm-state-empty span { color: var(--velm-text-muted); }

/* ── The passing message ── */
.velm-state-toast {
  position: fixed;
  left: 50%;
  bottom: max(var(--velm-inset), env(safe-area-inset-bottom));
  z-index: var(--velm-layer-toast);
  box-sizing: border-box;
  max-width: min(480px, calc(100vw - 2 * var(--velm-inset)));
  padding: var(--velm-space-2) var(--velm-space-4);
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-menu);
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  translate: -50% 0;
  pointer-events: none;
  animation: velm-state-toast-rise var(--velm-duration) var(--velm-ease-out) both;
}
/* A failure: the error card's badge, small, before the words. Above the [hidden] rule, which
   must win over this display. */
.velm-state-toast[data-tone='error'] {
  display: flex;
  align-items: center;
  gap: var(--velm-space-2);
  padding-left: var(--velm-space-3);
}
.velm-state-toast[data-tone='error']::before {
  content: '!';
  flex: none;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--velm-danger-soft);
  color: var(--velm-danger-text);
  font-size: var(--velm-size-meta);
  font-weight: var(--velm-weight-semibold);
  line-height: 1;
}
.velm-state-toast[hidden] { display: none; }
.velm-state-toast[data-leaving] {
  opacity: 0;
  transition: opacity var(--velm-duration) var(--velm-ease-out);
}

@keyframes velm-state-fade { from { opacity: 0; } }
@keyframes velm-state-rise { from { opacity: 0; translate: 0 6px; } }
@keyframes velm-state-toast-rise { from { opacity: 0; translate: -50% 6px; } }
@keyframes velm-state-spin { to { rotate: 360deg; } }
@keyframes velm-state-breathe { 50% { opacity: 0.4; } }

@media (prefers-reduced-motion: reduce) {
  /* A spinner is motion; a slow fade is not vestibular, and still says "working". */
  .velm-state-spinner { animation: velm-state-breathe 1.6s ease-in-out infinite; }
  .velm-state-loading { animation-duration: 0ms; }
}
`;

/**
 * The plain sentence for a raw failure, and the host's code for it.
 *
 * `code` is the one `viewer.js` puts on its `velm:boot` event when there is one
 * (`docs/embed/protocol.md`: init-timeout, unauthorized, api-unreachable, no-webgpu,
 * gpu-unavailable, board-missing, bad-board, internal); without it the raw words decide.
 */
function classify(raw, code = '') {
  const text = String(raw || '');
  const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
  if (code === 'no-webgpu') return GPU_ABSENT;
  if (code === 'gpu-unavailable') return GPU_REFUSED;
  if (code === 'unauthorized') return classify('answered 401');
  if (code === 'board-missing') return classify('answered 404');
  if (code === 'api-unreachable' || code === 'init-timeout') return classify('could not reach');
  if (code === 'bad-board') return classify('not a Velm board');
  if (/answered 40[13]\b|\?token=|needs a token|token is not right/i.test(text)) {
    return {
      code: 'unauthorized',
      title: 'Velm couldn’t sign in to your boards',
      // `index.html`'s own 401 sentences are already written for a person; keep them.
      body: /^[A-Z].*\.$/.test(text)
        ? text
        : 'The board server did not accept this page’s key. Open the board again from the list.',
    };
  }
  if (/answered 404\b/.test(text)) {
    return {
      code: 'board-missing',
      title: 'This board isn’t there any more',
      body: 'It may have been deleted, or moved to another server. The list shows every board you can open.',
    };
  }
  if (/could not reach|failed to fetch|networkerror|load failed|answered 5\d\d\b/i.test(text)) {
    return {
      code: 'velmd-unreachable',
      title: 'Velm can’t reach your boards',
      body: 'The board server isn’t answering. It may still be starting — try again in a moment.',
    };
  }
  if (/not a velm board/i.test(text)) {
    return {
      code: 'internal',
      title: 'This board can’t be read',
      body: 'The file arrived, but it isn’t a board this version of Velm can open.',
    };
  }
  if (!hasGpu || /webgpu|\bgpu\b|adapter|cannot draw on that canvas/i.test(text)) {
    return hasGpu ? GPU_REFUSED : GPU_ABSENT;
  }
  return {
    code: 'internal',
    title: 'This board couldn’t be opened',
    body: 'Something went wrong while opening it. Trying again usually helps.',
  };
}

const GPU_ABSENT = {
  code: 'no-webgpu',
  title: 'This browser can’t draw boards',
  body: 'Velm draws boards with WebGPU, and this browser doesn’t offer it. Update to the latest '
    + 'version, or open Velm in a current Chrome, Edge or Safari (macOS and iPadOS 26).',
};
const GPU_REFUSED = {
  code: 'gpu-unavailable',
  title: 'The graphics card isn’t available',
  body: 'Velm draws boards on the graphics card, and this browser would not hand one over. '
    + 'Restarting the app usually fixes it. If it does not, update your system — on an iPad, '
    + 'Safari draws boards from iPadOS 26.',
};

/** What a boot step is called on screen. */
function stepLabel(text) {
  if (/^Asking for a GPU/i.test(text)) return 'Preparing graphics…';
  if (/^Fetching the board/i.test(text)) return 'Loading board…';
  return 'Opening board…';
}

const isBootStep = (text) => !text || /^(Starting|Asking for a GPU|Fetching the board)/i.test(text);
const READY = /^(\d+) items · /;

let mounted = false;
/** The wasm module, once `chrome.js` hands it over: how the empty hint sees items arrive. */
let board = null;

/**
 * Lets the empty-board hint watch the board itself. Without it the hint only leaves at a
 * touch, and a board filled by a collaborator, a dropped file or a paste from the menu kept
 * saying "This board is empty" over its own items.
 */
export function watchBoard(mod) {
  board = mod || null;
}

/** Items on the board, from `velm_edit_report()`'s fifth field; 0 when it cannot say. */
function itemCount() {
  if (!board || typeof board.velm_edit_report !== 'function') return 0;
  try {
    return Number(String(board.velm_edit_report()).split(' ')[4]) || 0;
  } catch {
    return 0;
  }
}

/**
 * Present `#velm-status` as designed states. Idempotent: `index.html` may call it before the
 * wasm loads and `chrome.js` calls it again after, and only the first call does anything.
 */
export function mountStatus(doc = document, { token } = {}) {
  if (mounted) return;
  const line = doc.getElementById('velm-status');
  if (!line) return;
  mounted = true;

  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.append(style);
  }

  const win = doc.defaultView || window;
  const root = doc.documentElement;
  const params = new URLSearchParams(win.location.search);
  // `?debug` and `?debug=1` ask for the line; `?debug=0` (or `false`) is somebody saying no,
  // and `viewer.js` reads it that way too (its reports want exactly `1`).
  const debug = params.has('debug') && !/^(0|false|no|off)$/i.test(params.get('debug') || '');
  if (params.has('selftest') || debug) root.dataset.velmDebug = '';

  const layer = doc.createElement('div');
  layer.className = 'velm-state';
  layer.hidden = true;
  const toast = doc.createElement('div');
  toast.className = 'velm-state-toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.hidden = true;
  line.insertAdjacentElement('afterend', layer);
  layer.insertAdjacentElement('afterend', toast);

  const state = { phase: '', shown: '', slowTimer: 0, toastTimer: 0, emptyArmed: false };

  const announce = (phase, code, message) => {
    root.dataset.velmBoot = phase;
    try {
      win.dispatchEvent(new CustomEvent('velm:status', { detail: { phase, code, message } }));
    } catch (error) {
      // A page with no CustomEvent has no listener either.
    }
  };

  const libraryHref = () => {
    const url = new URL('./boards.html', win.location.href);
    if (token) url.searchParams.set('token', token);
    const embed = params.get('embed');
    if (embed) url.searchParams.set('embed', embed);
    return url.href;
  };

  const actionButton = (label, { primary = false, href = null, run = null } = {}) => {
    const node = doc.createElement(href ? 'a' : 'button');
    node.className = 'velm-state-btn';
    if (href) node.href = href;
    else node.type = 'button';
    if (primary) node.dataset.primary = '';
    node.textContent = label;
    if (run) node.addEventListener('click', run);
    return node;
  };

  const showLoading = (text) => {
    win.clearTimeout(state.slowTimer);
    layer.textContent = '';
    const box = doc.createElement('div');
    box.className = 'velm-state-loading';
    box.setAttribute('role', 'status');
    const spinner = doc.createElement('div');
    spinner.className = 'velm-state-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const label = doc.createElement('div');
    label.textContent = stepLabel(text);
    const slow = doc.createElement('div');
    slow.className = 'velm-state-slow';
    slow.hidden = true;
    const note = doc.createElement('div');
    note.textContent = 'This is taking longer than usual.';
    slow.append(note, actionButton('Reload', { run: () => win.location.reload() }));
    box.append(spinner, label, slow);
    layer.append(box);
    layer.hidden = false;
    state.slowTimer = win.setTimeout(() => { slow.hidden = false; }, SLOW_AFTER_MS);
  };

  const showCard = (raw, code = '') => {
    win.clearTimeout(state.slowTimer);
    const what = classify(raw, code);
    const gpu = what.code === 'no-webgpu' || what.code === 'gpu-unavailable';
    layer.textContent = '';
    const card = doc.createElement('div');
    card.className = 'velm-state-card';
    card.dataset.kind = gpu ? 'no-webgpu' : 'error';
    card.setAttribute('role', 'alert');
    const badge = doc.createElement('div');
    badge.className = 'velm-state-badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = '!';
    const title = doc.createElement('h1');
    title.className = 'velm-state-title';
    title.textContent = what.title;
    const body = doc.createElement('p');
    body.className = 'velm-state-body';
    body.textContent = what.body;
    card.append(badge, title, body);
    // The raw words, folded: the sentence above is for the person, this is for whoever they
    // send a screenshot to.
    if (raw && raw !== what.body) {
      const details = doc.createElement('details');
      details.className = 'velm-state-details';
      const summary = doc.createElement('summary');
      summary.textContent = 'Details';
      const code = doc.createElement('code');
      code.textContent = raw;
      details.append(summary, code);
      card.append(details);
    }
    const actions = doc.createElement('div');
    actions.className = 'velm-state-actions';
    // In a board tab the library is the shell's to show (`viewer.js` hands over
    // `velmShowLibrary`); a link there would load the whole library inside the tab.
    if (typeof win.velmShowLibrary === 'function') {
      actions.append(actionButton('All boards', { run: () => win.velmShowLibrary() }));
    } else if (params.get('board')) {
      actions.append(actionButton('All boards', { href: libraryHref() }));
    }
    actions.append(actionButton('Try again', { primary: true, run: () => win.location.reload() }));
    card.append(actions);
    layer.append(card);
    layer.hidden = false;
    announce(gpu ? 'no-webgpu' : 'error', what.code, raw);
  };

  const showEmpty = () => {
    if (state.phase !== 'ready' || itemCount() > 0) return;
    layer.textContent = '';
    const box = doc.createElement('div');
    box.className = 'velm-state-empty';
    const head = doc.createElement('strong');
    head.textContent = 'This board is empty';
    const sub = doc.createElement('span');
    sub.textContent = doc.querySelector('.velm-tools')
      ? 'Pick a sticky note, text or a shape from the toolbar to begin.'
      : 'There is nothing on it yet.';
    box.append(head, sub);
    layer.append(box);
    layer.hidden = false;
    // Gone at the first touch of the board or the first item on it, and for good.
    const canvas = doc.getElementById('canvas');
    let watch = 0;
    const away = () => {
      win.clearInterval(watch);
      if (canvas) canvas.removeEventListener('pointerdown', away);
      win.removeEventListener('keydown', away);
      win.removeEventListener('drop', away);
      if (!box.isConnected) return;
      layer.hidden = true;
      layer.textContent = '';
    };
    if (canvas) canvas.addEventListener('pointerdown', away);
    win.addEventListener('keydown', away);
    win.addEventListener('drop', away);
    watch = win.setInterval(() => {
      if (!box.isConnected || itemCount() > 0) away();
    }, 500);
  };

  const showToast = (text, error) => {
    win.clearTimeout(state.toastTimer);
    toast.removeAttribute('data-leaving');
    if (error) toast.dataset.tone = 'error';
    else delete toast.dataset.tone;
    toast.setAttribute('aria-live', error ? 'assertive' : 'polite');
    toast.textContent = text;
    toast.hidden = false;
    // Restart the entrance for a second message in a row.
    toast.style.animation = 'none';
    void toast.offsetWidth;
    toast.style.animation = '';
    state.toastTimer = win.setTimeout(() => {
      toast.dataset.leaving = '';
      state.toastTimer = win.setTimeout(() => { toast.hidden = true; }, 200);
    }, error ? ERROR_TOAST_MS : TOAST_MS);
  };

  const read = () => {
    const text = (line.textContent || '').trim();
    const again = text === state.shown;
    state.shown = text;
    // `index.html`'s board list hides the line along with the canvas: nothing is booting.
    if (line.hidden && !text) return;

    if (state.phase === 'ready' || state.phase === 'message') {
      // After the board is up, anything written is a passing message — `tools.js`'s `say()`,
      // or a fixture's verdict under `?selftest`, where the raw line is already showing. Every
      // write is one: "Exported Board.png." twice is two exports, and the second is said too.
      if (!text || READY.test(text) || root.dataset.velmDebug !== undefined) return;
      state.phase = 'message';
      showToast(text, line.dataset.velmTone === 'error');
      return;
    }
    if (again && state.phase) return;
    if (state.phase === 'error' || state.phase === 'no-webgpu') return;

    if (isBootStep(text)) {
      // ⚠ A missing `navigator.gpu` cannot become a GPU by waiting, and the wasm may not say
      // so — on some engines the adapter request never settles. Decided here, at the step.
      if (/^Asking for a GPU/i.test(text) && !('gpu' in navigator)) {
        state.phase = 'no-webgpu';
        showCard('navigator.gpu is not available in this browser.');
        return;
      }
      if (state.phase !== 'loading') announce('loading', '', text);
      state.phase = 'loading';
      showLoading(text);
      return;
    }
    const ready = READY.exec(text);
    if (ready) {
      win.clearTimeout(state.slowTimer);
      layer.hidden = true;
      layer.textContent = '';
      state.phase = 'ready';
      announce('ready', '', text);
      // After the toolbar has had its moment to mount, so the hint can name it.
      if (Number(ready[1]) === 0) win.setTimeout(showEmpty, 700);
      return;
    }
    state.phase = 'error';
    showCard(text);
  };

  // `viewer.js` says what boot decided in so many words (`velm:boot`, detail
  // `{ state: "starting" | "ready" | "failed", code, message }`): taken over the line's text
  // whenever it arrives, because a code is a better witness than a sentence.
  win.addEventListener('velm:boot', (event) => {
    const detail = (event && event.detail) || {};
    if (detail.state === 'failed' && state.phase !== 'error' && state.phase !== 'no-webgpu') {
      state.phase = 'error';
      showCard(String(detail.message || line.textContent || ''), String(detail.code || ''));
    } else if (detail.state === 'ready' && (state.phase === 'loading' || !state.phase)) {
      win.clearTimeout(state.slowTimer);
      layer.hidden = true;
      layer.textContent = '';
      state.phase = 'ready';
      announce('ready', '', String(detail.message || ''));
    }
  });

  new win.MutationObserver(read).observe(line, { childList: true, characterData: true, subtree: true });
  read();
}
