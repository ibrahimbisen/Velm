// The desktop's command table in the browser: every command, its menu, its keys, the rule that
// greys it, and the registry that says how the browser runs it.
//
// The table itself is `commands-table.js`, generated from `vellum_ui::Command` by
// `crates/vellum-ui/tests/web_commands.rs`, which fails when the two drift — so a command added,
// renamed, rebound or regated on the desktop cannot leave this list behind. This file adds what
// only the browser knows:
//
//   - **How each command runs here.** `registerCommand(id, { run, available, keys })`. `id` is
//     the `Command` variant's name (`BringForward`, `ZoomToFit`…). Modules register what they
//     own (`board-extras.js` the built-ins; `arrange.js` the arrange verbs). A command nobody
//     registered is listed, greyed, with `NOT_HERE` as its reason.
//   - **Which keys the browser really binds** (`WEB_KEYS`). The desktop's ⌘N, ⌘O, ⌘W, ⌘+, ⌘−
//     and ⌘0 belong to the browser in a tab; a hint for a chord nothing listens to describes a
//     gesture the reader cannot perform, so the palette and the sheet print only these.
//   - **The palette's matching**, the desktop's (`command_palette.rs` `matches`): every word of
//     the query is a substring of the label and the menu trail. When nothing matches that way a
//     subsequence match is tried, so `prsnt` still finds *Presentation mode*.
//
// Pure: nothing here touches the DOM at import time, so `web/tests/vp_view.test.mjs` runs it in
// Node.

import { COMMANDS, MENUS, MENU_ORDER, TOOLS, VERSION } from './commands-table.js';

export { COMMANDS, MENUS, MENU_ORDER, TOOLS, VERSION };

/** The reason a command the desktop has, and this page does not run, is greyed. */
export const NOT_HERE = 'Not in the browser yet';

/** The project's documents, which the desktop lists in *Documentation* (`actions.rs`). */
export const DOCS_BASE = 'https://github.com/ibrahimbisen/Velm/blob/main/docs/';

/** The desktop's *Documentation* list, file and what it is, in its order. */
export const DOCUMENTS = Object.freeze([
  ['01-architecture.md', 'why native, and the performance argument'],
  ['02-miro-formats.md', 'the reverse-engineering record'],
  ['04-ui-reference.md', 'Miro’s real layout and shortcuts'],
  ['05-design-language.md', 'the palette, and what the chrome may look like'],
  ['06-mouse-controls.md', 'every mouse binding and why'],
  ['features/README.md', 'the parity contract'],
]);

/**
 * The keys the browser version binds, by command. The first is the one the palette prints.
 *
 * Who binds each: `tools.js` (undo, redo, select all, duplicate, lock, unlock, front, back,
 * Delete), `pictures.js` (the browser's own cut / copy / paste events), `find.js` (⌘F),
 * `chrome.js` (the bare `+`, `−` and `0` — ⌘ with them is the browser's page zoom), and
 * `board-extras.js` (⌘K, ⌥⌘M, ⌥⌘P, ⇧⌘P, ⌘, ⌘S, ⇧⌘1), and `arrange.js` (⌘], ⌘[, ⌘G, ⇧⌘U,
 * ⇧⌘2, ⇧⌘S — it registers them as its `keys` too; they are here so the library's palette and
 * shortcut sheet, which have no board and so no `arrange.js`, print them as well). A module
 * that registers a command may add its own with `keys`, which win.
 */
export const WEB_KEYS = Object.freeze({
  CommandPalette: ['Mod+K'],
  Save: ['Mod+S'],
  SaveAs: ['Mod+Shift+S'],
  Undo: ['Mod+Z'],
  Redo: ['Mod+Shift+Z', 'Mod+Y'],
  Find: ['Mod+F'],
  Cut: ['Mod+X'],
  Copy: ['Mod+C'],
  Paste: ['Mod+V'],
  Duplicate: ['Mod+D'],
  Delete: ['Delete', 'Backspace'],
  SelectAll: ['Mod+A'],
  BringToFront: ['Mod+Shift+]'],
  BringForward: ['Mod+]'],
  SendBackward: ['Mod+['],
  SendToBack: ['Mod+Shift+['],
  Group: ['Mod+G'],
  Ungroup: ['Mod+Shift+U'],
  Lock: ['Mod+Shift+L'],
  Unlock: ['Mod+Alt+L'],
  ZoomIn: ['+'],
  ZoomOut: ['-'],
  ZoomToFit: ['Mod+Shift+1', '0'],
  ZoomToSelection: ['Mod+Shift+2'],
  ToggleMinimap: ['Mod+Alt+M'],
  TogglePropertiesPanel: ['Mod+Alt+P'],
  PresentationMode: ['Mod+Shift+P'],
  OpenSettings: ['Mod+,'],
});

// ─────────────────────────────────────────────────────────────── the registry

const registry = new Map();
const watchers = new Set();

function changed() {
  for (const fn of watchers) {
    try {
      fn();
    } catch (error) {
      console.error(error);
    }
  }
}

/**
 * Say how this page runs command `id`.
 *
 *     const remove = registerCommand('Group', {
 *       run: () => group(),
 *       available: () => (canGroup() ? true : 'Select at least two items'),
 *       keys: ['Mod+G'],
 *     });
 *
 * `run()` may return a promise. `available()`, optional, is asked after the desktop's own rule
 * (`gates`) has passed: `true`, or a sentence saying why not (shown greyed, as the desktop does
 * on hover). `keys`, optional, are the chords the registrant itself binds, for the palette and
 * the shortcut sheet — never one it does not listen for. Registering an id twice replaces the
 * first. Answers a function that takes the registration back out.
 */
export function registerCommand(id, handler) {
  if (!byId(id) || !handler || typeof handler.run !== 'function') return () => {};
  const entry = { run: handler.run, available: handler.available, keys: handler.keys };
  registry.set(id, entry);
  changed();
  return () => {
    if (registry.get(id) === entry) {
      registry.delete(id);
      changed();
    }
  };
}

/** How command `id` runs here, or `null`. */
export function commandHandler(id) {
  return registry.get(id) || null;
}

/** Run `fn` whenever a command is registered or removed. Answers the remover. */
export function watchRegistry(fn) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

/** The table's row for `id`, or `null`. */
export function byId(id) {
  return COMMANDS.find((command) => command.id === id) || null;
}

// ─────────────────────────────────────────────────────────────── availability

/**
 * What the board looks like to the availability rules — `CommandContext`'s fields:
 * `{ board, saved, dirty, undo, redo, clipboard, selected, anyLocked, allLocked, anyGroup,
 * opaque }`. `opaque` is the desktop's `transparency_blocked`.
 */
export const EMPTY_CONTEXT = Object.freeze({
  board: false, saved: false, dirty: false, undo: false, redo: false, clipboard: false,
  selected: 0, anyLocked: false, allLocked: false, anyGroup: false, opaque: false,
});

/** Whether one gate holds in `ctx`. An unknown gate holds nowhere: greyed, never run blind. */
export function gateHolds(token, ctx) {
  const at = String(token).indexOf(':');
  const name = at < 0 ? token : token.slice(0, at);
  switch (name) {
    case 'board': return Boolean(ctx.board);
    case 'saved': return Boolean(ctx.saved);
    case 'dirty': return Boolean(ctx.dirty);
    case 'undo': return Boolean(ctx.undo);
    case 'redo': return Boolean(ctx.redo);
    case 'clipboard': return Boolean(ctx.clipboard);
    case 'selected': return Number(ctx.selected) >= Number(token.slice(at + 1));
    case 'unlocked': return !ctx.allLocked;
    case 'anyLocked': return Boolean(ctx.anyLocked);
    case 'anyGroup': return Boolean(ctx.anyGroup);
    case 'notOpaque': return !ctx.opaque;
    default: return false;
  }
}

/** The desktop's answer for `command` in `ctx`: `true`, or the sentence the first failing gate gives. */
export function nativeAvailability(command, ctx) {
  for (const [token, why] of command.gates) {
    if (!gateHolds(token, ctx)) return why;
  }
  return true;
}

/**
 * Whether `command` can run here now: the desktop's rule first (so the reasons are the
 * desktop's), then whether this page runs it at all, then the registrant's own check.
 */
export function availability(command, ctx, handler = commandHandler(command.id)) {
  const native = nativeAvailability(command, ctx);
  if (native !== true) return native;
  if (!handler) return NOT_HERE;
  if (typeof handler.available === 'function') {
    let answer;
    try {
      answer = handler.available();
    } catch (error) {
      console.error(error);
      return NOT_HERE;
    }
    if (answer === true) return true;
    if (typeof answer === 'string' && answer) return answer;
    return NOT_HERE;
  }
  return true;
}

// ─────────────────────────────────────────────────────────────── keys

/** The keys this page binds for `command`: a registrant's own, else `WEB_KEYS`. */
export function webKeys(command, handler = commandHandler(command.id)) {
  if (handler && Array.isArray(handler.keys) && handler.keys.length) return handler.keys.slice();
  return (WEB_KEYS[command.id] || []).slice();
}

/** Whether this is a Mac (⌘ rather than Ctrl). */
export function isMacPlatform(nav = globalThis.navigator) {
  const platform = nav ? String(nav.platform || nav.userAgent || '') : '';
  return /Mac|iPhone|iPad|iPod/i.test(platform);
}

const CODES = { ',': 'Comma', '[': 'BracketLeft', ']': 'BracketRight', '-': 'Minus', '=': 'Equal', '.': 'Period' };

/**
 * Whether a `keydown` is the chord `spec` (`'Mod+Shift+P'`). `Mod` is ⌘ on a Mac and Ctrl
 * elsewhere, and exactly that one: ⌃⌘F is full screen on a Mac, not ⌘F. The key is matched by
 * its **position** (`event.code`) for letters, digits and punctuation, because ⌥M on a Mac
 * types `µ` and ⇧1 types `!`; `event.key` is the fallback for an engine without `code`.
 */
export function chordMatches(spec, event, mac = isMacPlatform()) {
  const parts = String(spec).split('+');
  // `Mod++` is the plus key.
  let key = parts.pop();
  if (key === '' && parts[parts.length - 1] === '') {
    parts.pop();
    key = '+';
  }
  const has = (name) => parts.includes(name);
  const wantMod = has('Mod');
  const primary = mac ? Boolean(event.metaKey) : Boolean(event.ctrlKey);
  const other = mac ? Boolean(event.ctrlKey) : Boolean(event.metaKey);
  if (wantMod !== primary || other) return false;
  if (has('Alt') !== Boolean(event.altKey)) return false;
  if (has('Shift') !== Boolean(event.shiftKey)) return false;
  const code = String(event.code || '');
  if (/^[A-Z]$/i.test(key)) {
    if (code) return code === `Key${key.toUpperCase()}`;
    return String(event.key || '').toLowerCase() === key.toLowerCase();
  }
  if (/^[0-9]$/.test(key)) {
    if (code) return code === `Digit${key}` || code === `Numpad${key}`;
    return event.key === key;
  }
  if (CODES[key] && code) return code === CODES[key];
  return event.key === key;
}

// ─────────────────────────────────────────────────────────────── search

/** Where a command lives: `Edit`, or `Edit · Arrange` for one in a submenu. */
export function trail(command) {
  return command.sub ? `${command.menu} · ${command.sub}` : command.menu;
}

function haystack(command) {
  return `${command.label} ${command.menu} ${command.sub || ''}`.toLowerCase();
}

/** The desktop's rule: every word of `query` is in the label or the menu trail. */
export function matchesWords(command, query) {
  const text = haystack(command);
  return String(query).toLowerCase().split(/\s+/).filter(Boolean).every((word) => text.includes(word));
}

/**
 * A subsequence match of `query` (spaces ignored) over the label, then over the whole trail;
 * higher is better, `null` for none. A run of consecutive letters and a letter that starts a
 * word score more, so `zfit` puts *Zoom to fit* above *Zoom to selection*.
 */
export function fuzzyScore(command, query) {
  const needle = String(query).toLowerCase().replace(/\s+/g, '');
  if (!needle) return 0;
  const score = (text) => {
    let at = 0;
    let total = 0;
    let run = 0;
    for (const char of needle) {
      const found = text.indexOf(char, at);
      if (found < 0) return null;
      run = found === at && at > 0 ? run + 1 : 0;
      const wordStart = found === 0 || /[\s·(–-]/.test(text[found - 1]);
      total += 1 + run * 2 + (wordStart ? 3 : 0) - Math.min(found - at, 5) * 0.1;
      at = found + 1;
    }
    return total;
  };
  const label = score(command.label.toLowerCase());
  if (label !== null) return label + 1;
  return score(haystack(command));
}

/**
 * The palette's rows for `query`, as `{ command, available }`: the desktop's word match, in
 * the table's order; or, when that finds nothing, the subsequence match, best first. Either
 * way the rows that can run come first and the order is otherwise kept, as the desktop's
 * stable sort does.
 */
export function searchCommands(query, ctx, { handlerFor = commandHandler } = {}) {
  let found = COMMANDS.filter((command) => matchesWords(command, query));
  let fuzzy = false;
  if (!found.length && String(query).trim()) {
    fuzzy = true;
    found = COMMANDS
      .map((command, index) => ({ command, index, score: fuzzyScore(command, query) }))
      .filter((row) => row.score !== null)
      .sort((a, b) => (b.score - a.score) || (a.index - b.index))
      .map((row) => row.command);
  }
  const rows = found.map((command) => ({ command, available: availability(command, ctx, handlerFor(command.id)) }));
  const enabled = rows.filter((row) => row.available === true);
  const disabled = rows.filter((row) => row.available !== true);
  return { rows: [...enabled, ...disabled], fuzzy };
}

/** The next enabled row from `from` in direction `step` (±1), wrapping; `-1` when none can run. */
export function nextEnabled(rows, from, step) {
  const count = rows.length;
  if (!count) return -1;
  for (let i = 1; i <= count; i += 1) {
    const at = (((from + step * i) % count) + count) % count;
    if (rows[at].available === true) return at;
  }
  return -1;
}

// ─────────────────────────────────────────────────────────────── the shortcut sheet

/**
 * The browser's own mouse and touch bindings, in the desktop sheet's words where the binding is
 * the same (`actions.rs` `shortcut_reference`). Not generated: these are this page's gestures
 * (`crates/vellum-web/src/input.rs`, `tools.js`), and where they differ from the desktop's — the
 * wheel only zooms here, a finger pans — the row says what the browser does.
 */
export const POINTER_ROWS = Object.freeze([
  ['Marquee select', 'Drag on empty board with Select'],
  ['Everything the selection can do', 'Right click it — or the ⋮ on its toolbar'],
  ['The canvas’s own menu', 'Right click empty board'],
  ['The same menus on a touchscreen', 'Press and hold'],
  ['Pan', 'Drag with Hand (H) · one finger'],
  ['Zoom, anchored at the cursor', 'Wheel · pinch'],
  ['Place one, then back to Select', 'Click with a create tool'],
  ['Connect two items', 'Drag between them with the connector'],
  ['Put the caret in an item', 'Double click it'],
  ['Hold off snapping for one drag', `${isMacPlatform() ? '⌘' : 'Ctrl'} while dragging`],
  ['Nudge the selection', 'Arrow keys · Shift for a bigger step'],
  ['Step back: caret, selection, tool', 'Esc'],
]);

/**
 * The sheet, as the desktop builds it: *Mouse*, *Tools*, then one section per menu listing
 * every command that has a key — here, a key the browser binds. `label(spec)` spells a chord
 * (`chrome.js` `shortcutLabel`). Sections are `{ heading, rows: [[what, keys]], prose? }`; `prose`
 * marks the mouse section, whose right-hand side is a sentence rather than a chord.
 */
export function shortcutSections(label, { handlerFor = commandHandler } = {}) {
  const sections = [{ heading: 'Mouse and touch', rows: POINTER_ROWS.map((row) => row.slice()), prose: true }];
  sections.push({
    heading: 'Tools',
    rows: TOOLS.filter((tool) => tool.key).map((tool) => [
      tool.label,
      tool.alternate ? `${tool.key} or ${tool.alternate}` : tool.key,
    ]),
  });
  for (const menu of MENUS) {
    const rows = [];
    for (const command of COMMANDS) {
      if (command.menu !== menu) continue;
      const keys = webKeys(command, handlerFor(command.id));
      if (!keys.length) continue;
      // Two keys that spell the same on this platform (Delete and Backspace are both ⌫ on a
      // Mac) are one entry, not "⌫ or ⌫".
      rows.push([command.label, [...new Set(keys.map(label))].join(' or ')]);
    }
    // A menu whose commands all lack bindings earns no heading — the desktop's rule.
    if (rows.length) sections.push({ heading: menu, rows });
  }
  return sections;
}

/**
 * `chrome.js` `shortcutLabel`, taught that the key itself may be "+": it splits a spec on "+",
 * so "+" and "Mod++" (*Zoom in*) would spell as nothing. Every label this page prints goes
 * through this.
 */
export function labelWith(shortcutLabel) {
  return (spec) => {
    const text = String(spec || '');
    if (text === '+' || text.endsWith('++')) {
      return String(shortcutLabel(`${text.slice(0, -1)}Plus`)).replace(/Plus$/, '+');
    }
    return shortcutLabel(text);
  };
}

/** *About Velm*, the desktop's sentences with this page's version and server. */
export function aboutText({ version = '', build = '', server = '' } = {}) {
  const head = `Velm ${version || '(unknown version)'}${build ? ` · build ${build}` : ''}`;
  const where = server
    ? `Boards are SQLite files you own, kept by the Velm server at ${server}.`
    : 'Boards are SQLite files you own, kept by the Velm server this page talks to.';
  return [head, '', 'A native infinite canvas, here in a browser.', 'No account, no cloud, no telemetry.', where];
}
