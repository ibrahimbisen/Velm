// The minimap: the whole board in the corner, every item in its own colour, and the part on
// screen outlined in the accent — the desktop's (`vellum-app` `draw.rs` `push_minimap`,
// `app.rs` `minimap_rect`), plus a hand: press or drag on it and the view goes there.
//
// Where and how big, as the desktop: 200 × 132, bottom right, above the zoom cluster, and not
// at all in a window too small to spare a quarter of itself for it (narrower than 500 or lower
// than 360). Shown or hidden with *Minimap* (⌥⌘M, the View island's button, the palette), and
// the choice kept as the desktop keeps it (`library.json` `minimap`, through `settings.js`).
//
// The picture is the wasm's (`velm_minimap_pixels`): painted once each time the board changes
// — an edit, an undo, a sync from elsewhere, a theme — and reused every frame after, so a board
// of a hundred thousand items costs one pass when it changes and nothing while you pan. Each
// frame draws that picture and the outline (`velm_minimap_view`), which is two numbers' work.

import { el } from './export.js';

/** The desktop's panel, in CSS pixels. */
export const MAP_WIDTH = 200;
export const MAP_HEIGHT = 132;
/** The desktop's rule for a window too small to give the map room. */
export const MIN_WINDOW_WIDTH = MAP_WIDTH * 2.5;
export const MIN_WINDOW_HEIGHT = (MAP_HEIGHT + 48) * 2;

/** While items are being dragged the projection moves without a rebuild; repaint this often. */
const DRAG_REPAINT_MS = 120;

const STYLE_ID = 'velm-minimap-style';
const CSS = `
.velm-minimap {
  position: fixed;
  z-index: var(--velm-layer-popover, 30);
  right: max(var(--velm-inset), env(safe-area-inset-right));
  bottom: calc(max(var(--velm-inset), env(safe-area-inset-bottom)) + var(--velm-control) + 2 * var(--velm-island-pad) + var(--velm-space-2));
  width: ${MAP_WIDTH}px;
  height: ${MAP_HEIGHT}px;
  box-sizing: border-box;
  border-radius: var(--velm-radius-md);
  background: var(--velm-float);
  box-shadow: 0 0 0 1px var(--velm-edge), var(--velm-shadow-float);
  overflow: hidden;
  touch-action: none;
  cursor: default;
}
.velm-minimap[hidden] { display: none; }
.velm-minimap canvas { display: block; width: 100%; height: 100%; }
html[data-velm-presenting] .velm-minimap { display: none; }
`;

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).append(style);
}

/** Whether a window this size has room for the map (the desktop's `minimap_rect` test). */
export function roomForMap(width, height) {
  return width >= MIN_WINDOW_WIDTH && height >= MIN_WINDOW_HEIGHT;
}

/** `velm_minimap_view`'s answer, or `null` for `"none"`, `"busy"` or anything unreadable. */
export function readMapView(text) {
  if (typeof text !== 'string' || !text.startsWith('{')) return null;
  try {
    const view = JSON.parse(text);
    const ok = Array.isArray(view.view) && view.view.length === 4 && view.view.every(Number.isFinite);
    return ok ? view : null;
  } catch {
    return null;
  }
}

/**
 * Mount the map over the board. Starts hidden; `show(true)` puts it up. Answers
 * `{ show(on), toggle(), get shown(), node, unmount() }`, or `null` when the module has no map.
 * `onToggle(shown)` runs when it is shown or hidden, for the store and the View island.
 */
export function mountMinimap(mod, { doc = document, win = window, onToggle = null } = {}) {
  if (!mod || typeof mod.velm_minimap_pixels !== 'function' || typeof mod.velm_minimap_view !== 'function') {
    return null;
  }
  ensureStyle(doc);
  const node = el(doc, 'div', 'velm-minimap');
  node.hidden = true;
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', 'Minimap of the whole board. Press or drag on it to move the view.');
  node.title = 'Minimap — press or drag to move the view';
  const canvas = doc.createElement('canvas');
  node.append(canvas);
  doc.body.append(node);
  const ctx2d = canvas.getContext('2d');
  // The picture, kept between changes: painted onto its own canvas once, drawn each frame.
  const picture = doc.createElement('canvas');
  const pictureCtx = picture.getContext('2d');

  const state = {
    wanted: false,
    live: true,
    frame: 0,
    stamp: '',
    paintedAt: 0,
    hasPicture: false,
    ratio: 0,
    pointer: null,
    pending: null,
    accent: '',
  };

  const accent = () => {
    const value = win.getComputedStyle(node).getPropertyValue('--velm-accent').trim();
    return value || '#00a38c';
  };

  const repaintPicture = (width, height) => {
    let bytes;
    try {
      bytes = mod.velm_minimap_pixels(width, height, MAP_WIDTH);
    } catch (error) {
      // A poisoned module throws from every export; the map says nothing more.
      console.error(error);
      return false;
    }
    if (!bytes || bytes.length !== width * height * 4) return false;
    if (picture.width !== width || picture.height !== height) {
      picture.width = width;
      picture.height = height;
    }
    const image = new win.ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.length), width, height);
    pictureCtx.putImageData(image, 0, 0);
    return true;
  };

  const editing = () => {
    if (typeof mod.velm_edit_report !== 'function') return false;
    try {
      // `editing selection dragging marquee items`: a drag moves items without a rebuild.
      return String(mod.velm_edit_report()).split(' ')[2] === '1';
    } catch {
      return false;
    }
  };

  const draw = () => {
    state.frame = 0;
    if (!state.live || !state.wanted) return;
    const fits = roomForMap(win.innerWidth, win.innerHeight);
    if (!fits) {
      node.hidden = true;
      schedule();
      return;
    }
    let viewText;
    try {
      viewText = mod.velm_minimap_view(MAP_WIDTH, MAP_HEIGHT);
    } catch {
      return;
    }
    if (viewText === 'busy') {
      schedule();
      return;
    }
    const view = readMapView(viewText);
    // The desktop draws nothing at all for a board with nothing on it — not an empty panel.
    if (!view) {
      node.hidden = true;
      state.hasPicture = false;
      schedule();
      return;
    }
    node.hidden = false;
    const ratio = Math.max(1, Math.min(4, win.devicePixelRatio || 1));
    const width = Math.round(MAP_WIDTH * ratio);
    const height = Math.round(MAP_HEIGHT * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const stamp = typeof mod.velm_minimap_stamp === 'function' ? String(mod.velm_minimap_stamp()) : '';
    const now = Date.now();
    const dragging = editing();
    // A press that met a busy frame is tried again here, before the outline is drawn for it.
    if (state.pending) pendingGo();
    if (stamp !== 'busy' && (stamp !== state.stamp || ratio !== state.ratio || !state.hasPicture
        || (dragging && now - state.paintedAt > DRAG_REPAINT_MS))) {
      if (repaintPicture(width, height)) {
        state.stamp = stamp;
        state.ratio = ratio;
        state.paintedAt = now;
        state.hasPicture = true;
        state.accent = accent();
      }
    }
    ctx2d.clearRect(0, 0, width, height);
    if (state.hasPicture) ctx2d.drawImage(picture, 0, 0);
    // The outline: the accent, one CSS pixel, as the desktop's `with_border(accent, 1.0)`.
    const [x, y, w, h] = view.view;
    ctx2d.save();
    ctx2d.strokeStyle = state.accent || accent();
    ctx2d.lineWidth = ratio;
    ctx2d.strokeRect(x * ratio + ratio / 2, y * ratio + ratio / 2, Math.max(w * ratio - ratio, 1), Math.max(h * ratio - ratio, 1));
    ctx2d.restore();
    schedule();
  };

  function schedule() {
    if (!state.live || !state.wanted || state.frame) return;
    state.frame = win.requestAnimationFrame(draw);
  }

  // ── the hand ───────────────────────────────────────────────────────────
  function pendingGo() {
    if (!state.pending) return false;
    const { x, y } = state.pending;
    let answer = 'none';
    try {
      answer = mod.velm_minimap_go(x, y, MAP_WIDTH, MAP_HEIGHT);
    } catch {
      state.pending = null;
      return false;
    }
    if (answer !== 'busy') state.pending = null;
    return true;
  }

  const go = (event) => {
    const box = node.getBoundingClientRect();
    state.pending = { x: event.clientX - box.left, y: event.clientY - box.top };
    pendingGo();
    schedule();
  };
  node.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    state.pointer = event.pointerId;
    try {
      node.setPointerCapture(event.pointerId);
    } catch {
      /* a pointer that is already gone */
    }
    go(event);
  });
  node.addEventListener('pointermove', (event) => {
    if (state.pointer !== event.pointerId) return;
    event.preventDefault();
    go(event);
  });
  const release = (event) => {
    if (state.pointer !== event.pointerId) return;
    state.pointer = null;
  };
  node.addEventListener('pointerup', release);
  node.addEventListener('pointercancel', release);
  // The wheel over the map is not the board's: a zoom anchored under a 200-pixel panel would
  // land somewhere nobody is looking.
  node.addEventListener('wheel', (event) => event.preventDefault(), { passive: false });
  node.addEventListener('contextmenu', (event) => event.preventDefault());

  const show = (on) => {
    const next = Boolean(on);
    if (next === state.wanted) return;
    state.wanted = next;
    if (next) {
      state.hasPicture = false;
      schedule();
    } else {
      node.hidden = true;
      if (state.frame) win.cancelAnimationFrame(state.frame);
      state.frame = 0;
    }
    if (onToggle) onToggle(next);
  };

  return {
    node,
    show,
    toggle() {
      show(!state.wanted);
      return state.wanted;
    },
    get shown() {
      return state.wanted;
    },
    /** Whether the map is drawn now (shown, with a board, in a window big enough). */
    get visible() {
      return state.wanted && !node.hidden;
    },
    /** Paint the picture again on the next frame (a theme change the stamp cannot see). */
    refresh() {
      state.hasPicture = false;
      schedule();
    },
    unmount() {
      state.live = false;
      if (state.frame) win.cancelAnimationFrame(state.frame);
      node.remove();
    },
  };
}
