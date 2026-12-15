// The desktop's own settings, for the browser: *Align objects*, *Snap to grid*, *Fetch link
// previews* — the Board band of the desktop's Settings page (`vellum-ui` `library.rs`
// `general_settings`) — and the minimap's show/hide, which the desktop keeps beside them.
//
// **Stored where the desktop stores them**: `library.json`, under the desktop's keys and
// defaults, through velmd's `GET`/`POST /api/v1/preferences` (VB2's `prefs.rs`). Not in the
// board, because a switch is how a person works and not what a board says; not in
// `localStorage`, because a tab, the next tab and the host's settings page must agree, and only
// the server is shared by all three.
//
// The page has two ways to show them:
//   - **its own dialog** (`openSettingsDialog`), for a page with no host, or a host that does not
//     show Velm's settings itself;
//   - **the host's settings page**, when its `velm:init` said `settings: "host"`: Velm sends the
//     schema and the values (`velm:settings`) and the host sends a change back
//     (`velm:set-setting`). The shell does that half (`shell-extras.js`); see protocol.md §9.
//
// *Appearance* (accent colour, transparency) is not here: inside a host the accent is the
// host's (`velm:init` `colors.accent`), and a web view draws no translucent panels of its own.

import { authHeaders, el, makeButton, openDialog, resolveApiBase } from './export.js';

/** The keys a tab may read and change, and what each means when nothing was chosen. */
export const DEFAULTS = Object.freeze({
  align_objects: true,
  snap_to_grid: false,
  link_previews: true,
  minimap: false,
});

/** ⌘ on Apple devices, Ctrl elsewhere — the key that suspends snapping, by platform. */
function modifierWord(nav = globalThis.navigator) {
  const platform = nav ? String(nav.platform || nav.userAgent || '') : '';
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? '⌘' : 'Ctrl';
}

/**
 * What the host's settings page draws, and what Velm's own dialog draws: the desktop's rows,
 * with its words. `type` is `"boolean"` for every row today; a host should skip a type it does
 * not know rather than guess.
 */
export function settingsSchema(nav = globalThis.navigator) {
  return [
    {
      key: 'align_objects',
      section: 'Board',
      type: 'boolean',
      label: 'Align objects',
      description: `Miro's relative snapping: blue guides that suggest alignments and equal spacing as you drag. Loose rather than strict — hold ${modifierWord(nav)} to suspend it mid-drag.`,
      default: DEFAULTS.align_objects,
    },
    {
      key: 'snap_to_grid',
      section: 'Board',
      type: 'boolean',
      label: 'Snap to grid',
      description: 'Lands moves, resizes and new items on the grid lines you can actually see. Strict, which is why it is a separate switch and off by default.',
      default: DEFAULTS.snap_to_grid,
    },
    {
      key: 'link_previews',
      section: 'Board',
      type: 'boolean',
      label: 'Fetch link previews',
      description: 'Pasted links fetch their title, icon and picture. Only the cards on screen, three requests a frame, and never a card you have edited by hand. Off, Velm fetches nothing for a card.',
      default: DEFAULTS.link_previews,
    },
  ];
}

/** The values in a server answer, each a boolean, defaults where it says nothing. */
export function readValues(body) {
  const source = body && typeof body === 'object' ? body : {};
  const out = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    out[key] = typeof source[key] === 'boolean' ? source[key] : fallback;
  }
  return out;
}

/** `velm:settings`'s fields: the schema, every value, and the revision they were read at. */
export function settingsMessage(values, revision = '', nav = globalThis.navigator) {
  return { schema: settingsSchema(nav), values: { ...readValues(values) }, revision: String(revision || '') };
}

/** Whether `key`/`value` is a change a page may ask for. */
export function isSettingChange(key, value) {
  return Object.prototype.hasOwnProperty.call(DEFAULTS, key) && typeof value === 'boolean';
}

/** A sentence for a refused write. */
function refusal(status) {
  if (status === 403) return 'This server does not let this page change settings.';
  if (status === 404 || status === 405) return 'This server is too old to keep settings. Update velmd.';
  if (status === 409) return 'The settings changed somewhere else. Try again.';
  return `The server refused that (${status}).`;
}

/**
 * The settings as velmd has them: `load()`, `set(key, value)`, `values`, `watch(fn)`.
 *
 * `apiBase`/`blobBase`/`token` are the board modules' mount arguments (`'' `and a relative blob
 * base standalone; the API root and `null` in a host, where `embed.js` signs every request).
 * `set` is read-modify-write with `If-Match`, and on a 409 — another tab, the host, the desktop
 * pushing its filing — it reads again and sends the same change once more.
 */
export function createSettings({ apiBase = '', blobBase = '', token = null, win = globalThis } = {}) {
  const base = resolveApiBase({ apiBase, blobBase }, win.location ? win.location.href : 'http://localhost/');
  const url = base ? new URL('api/v1/preferences', base).href : null;
  const watchers = new Set();
  const state = { values: readValues(null), revision: '', loaded: false, missing: false };

  const notify = (source) => {
    for (const fn of watchers) {
      try {
        fn({ ...state.values }, source);
      } catch (error) {
        console.error(error);
      }
    }
  };

  const read = async () => {
    if (!url) throw new Error('This page has no server to keep settings on.');
    let response;
    try {
      response = await win.fetch(url, { cache: 'no-store', headers: authHeaders(token) });
    } catch {
      throw new Error('The server could not be reached.');
    }
    if (!response.ok) {
      if (response.status === 404 || response.status === 405) state.missing = true;
      throw new Error(refusal(response.status));
    }
    const body = await response.json().catch(() => null);
    state.values = readValues(body);
    state.revision = body && typeof body.revision === 'string' ? body.revision : '';
    state.loaded = true;
    return { ...state.values };
  };

  const settings = {
    get values() { return { ...state.values }; },
    get revision() { return state.revision; },
    get loaded() { return state.loaded; },
    /** Whether the server has no settings route at all (an older velmd). */
    get missing() { return state.missing; },
    async load() {
      const values = await read();
      notify('load');
      return values;
    },
    /** Take values another surface already wrote (a broadcast), without asking the server. */
    adopt(values, revision = '') {
      const next = readValues({ ...state.values, ...values });
      const changed = Object.keys(DEFAULTS).some((key) => next[key] !== state.values[key]);
      state.values = next;
      if (revision) state.revision = revision;
      if (changed) notify('adopt');
      return changed;
    },
    /** Change one switch. Answers the values after it, or throws a sentence. */
    async set(key, value) {
      if (!isSettingChange(key, value)) throw new Error('That is not a setting.');
      if (!url) throw new Error('This page has no server to keep settings on.');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const headers = authHeaders(token, { 'content-type': 'application/json' });
        if (state.revision) headers['if-match'] = `"${state.revision}"`;
        let response;
        try {
          response = await win.fetch(url, { method: 'POST', cache: 'no-store', headers, body: JSON.stringify({ [key]: value }) });
        } catch {
          throw new Error('The server could not be reached.');
        }
        if (response.status === 409 && attempt === 0) {
          await read();
          continue;
        }
        if (!response.ok) throw new Error(refusal(response.status));
        const body = await response.json().catch(() => null);
        state.values = readValues(body);
        state.revision = body && typeof body.revision === 'string' ? body.revision : state.revision;
        state.loaded = true;
        notify('set');
        return { ...state.values };
      }
      throw new Error(refusal(409));
    },
    watch(fn) {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
  };
  return settings;
}

/**
 * Velm's own Settings dialog: the Board band as switches, each saved the moment it is flipped.
 * `settings` is `createSettings`'s; `onChange(values, key)` runs after a change is stored, to put
 * it on the board. Answers the dialog (`openDialog`'s), or `null` when one is already open.
 */
export function openSettingsDialog(doc, settings, { onChange = null, onImport = null } = {}) {
  if (doc.querySelector('dialog.velm-settings-dialog')) return null;
  const dialog = openDialog(doc, {
    title: 'Settings',
    detail: 'How this board behaves, here and in every board you open. Kept by the Velm server, beside the desktop app’s.',
  });
  dialog.node.classList.add('velm-settings-dialog');
  const nav = (doc.defaultView || globalThis).navigator;
  const rows = new Map();
  const caption = el(doc, 'p', 'velm-io-caption', 'Board');
  dialog.body.append(caption);
  for (const row of settingsSchema(nav)) {
    const label = el(doc, 'label', 'velm-io-choice');
    const input = doc.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.name = row.key;
    input.checked = Boolean(settings.values[row.key]);
    input.disabled = !settings.loaded;
    label.append(input, el(doc, 'span', 'velm-io-choice-name', row.label), el(doc, 'span', 'velm-io-choice-hint', row.description));
    input.addEventListener('change', () => {
      const wanted = input.checked;
      input.disabled = true;
      input.dataset.saving = '1';
      dialog.setError('');
      settings.set(row.key, wanted)
        .then((values) => {
          if (onChange) onChange(values, row.key);
        })
        .catch((error) => {
          input.checked = Boolean(settings.values[row.key]);
          dialog.setError(error && error.message ? error.message : String(error));
        })
        .finally(() => {
          delete input.dataset.saving;
          input.disabled = false;
        });
    });
    rows.set(row.key, input);
    dialog.body.append(label);
  }
  if (typeof onImport === 'function') {
    dialog.body.append(el(doc, 'p', 'velm-io-caption', 'Import'));
    const row = el(doc, 'div', 'velm-io-choice');
    const go = makeButton(doc, 'Import from Miro…', {
      onClick: () => {
        dialog.close();
        Promise.resolve()
          .then(() => onImport())
          .catch(() => {});
      },
    });
    const words = el(doc, 'div', '');
    words.append(el(doc, 'span', 'velm-io-choice-hint', 'Copy a board in Miro and paste it into Velm. It arrives as a new board.'));
    row.append(go, words);
    dialog.body.append(row);
  }
  const note = el(doc, 'p', 'velm-io-meta', 'The accent colour follows the app around this page; panels in a browser are never translucent.');
  dialog.body.append(note);
  dialog.actions.append(makeButton(doc, 'Done', { kind: 'primary', onClick: () => dialog.close() }));

  // A change made elsewhere while this is open — another tab, the host, the palette — shows
  // here at once; a switch mid-save keeps what the person just pressed until the server answers.
  const sync = (values) => {
    for (const [key, input] of rows) {
      if (input.dataset.saving !== '1') input.checked = Boolean(values[key]);
    }
  };
  const unwatch = settings.watch((values) => sync(values));
  dialog.closed.then(unwatch);
  if (!settings.loaded) {
    settings.load()
      .then((values) => {
        for (const input of rows.values()) input.disabled = false;
        sync(values);
      })
      .catch((error) => dialog.setError(error && error.message ? error.message : String(error)));
  }
  return dialog;
}
