// Everything the desktop's menus can do on a board, reachable in a tab: the command palette
// (⌘K) over the whole command table, the shortcut sheet, *About*, *Documentation*, the minimap,
// the start view, presentation mode and the settings — and the keys the desktop binds to them.
//
// Mounted by `viewer.js` for every board, editable or not (`mountBoardExtras`). Each command the
// desktop has is registered here with the way this page runs it (`commands.js`
// `registerCommand`) — through the same exports and doors the rest of the page uses, never a
// second implementation: the export dialog is `window.velmExport`, history `velmHistory`, the
// clipboard verbs take `tools.js`'s path, a link card is filled by `velm_link_fill` as
// `links.js` fills one. A module that owns a command registers it itself and wins
// (`arrange.js`: group, align, distribute, forward/backward, zoom to selection, save as);
// what is registered here first is only ever a default, kept when nobody else offers one.

import { addBoardAction, addViewAction, refreshViewActions, shortcutLabel } from './chrome.js';
import { ICONS } from './icons.js';
import {
  availability,
  byId,
  chordMatches,
  commandHandler,
  isMacPlatform,
  labelWith,
  registerCommand,
  NOT_HERE,
} from './commands.js';
import { openAbout, openDocumentation, openPalette, openShortcuts } from './palette.js';
import { mountMinimap } from './minimap.js';
import { mountPresentation } from './present.js';
import { addressChoosesCamera, createStartView, untilFree } from './startview.js';
import { createSettings, openSettingsDialog } from './settings.js';
import { authHeaders, el, errorText, makeButton, openDialog, resolveApiBase, say } from './export.js';
import { openBoardElsewhere } from './search.js';
import { FilingRefusal, filingBody, filingFromLibrary, sameFiling, setStarred, trash } from './filing.js';
import { answerFor, previewUrl, seenKey } from './links.js';

/** The desktop's toasts for the link-preview switch (`actions.rs`). */
const LINKS_ON = 'Link previews on — cards will fetch their own titles and pictures';
const LINKS_OFF = 'Link previews off — cards keep the title and site they already have';
const READ_ONLY = 'This board cannot be edited here';
const BUSY = 'The board is busy; try again';

/** Commands that change the board: greyed on a board this tab cannot write to. */
const EDITS = new Set([
  'Undo', 'Redo', 'Cut', 'Paste', 'Duplicate', 'Delete', 'BringToFront', 'BringForward',
  'SendBackward', 'SendToBack', 'Group', 'Ungroup', 'Lock', 'Unlock', 'AlignLeft',
  'AlignCenterHorizontal', 'AlignRight', 'AlignTop', 'AlignMiddleVertical', 'AlignBottom',
  'DistributeHorizontally', 'DistributeVertically', 'FetchLinkPreviews', 'ImportFromMiro',
]);

/** The chords this module binds, by command. The rest are bound where their feature lives. */
const OWN_KEYS = [
  ['CommandPalette', 'Mod+K'],
  ['ToggleMinimap', 'Mod+Alt+M'],
  ['TogglePropertiesPanel', 'Mod+Alt+P'],
  ['PresentationMode', 'Mod+Shift+P'],
  ['OpenSettings', 'Mod+,'],
  ['Save', 'Mod+S'],
  ['ZoomToFit', 'Mod+Shift+1'],
];

const SNAP_KEY = 'velm.snapping';
const ZOOM_STEP = 1.25;

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** The first of `names` this module exports, or `null`. */
function exported(mod, ...names) {
  for (const name of names) if (typeof mod[name] === 'function') return mod[name];
  return null;
}

/**
 * What the availability rules see (`commands.js` `EMPTY_CONTEXT`), read off the module now.
 * Pure over `mod`, so the test drives it with a fake.
 */
export function boardContext(mod, { boardId = null } = {}) {
  const call = (name, fallback) => {
    if (typeof mod[name] !== 'function') return fallback;
    try {
      return mod[name]();
    } catch {
      return fallback;
    }
  };
  const camera = String(call('camera_report', 'none'));
  const summary = parseJson(String(call('selection_summary', '{}')), {}) || {};
  const count = Number(summary.count) || 0;
  const locked = Number(summary.locked_count) || 0;
  const kinds = Array.isArray(summary.kinds) ? summary.kinds : [];
  const [undo, redo] = String(call('velm_history_state', '0 0')).trim().split(/\s+/);
  const held = Number(String(call('velm_clip_report', '0')).trim().split(/\s+/)[0]) || 0;
  return {
    board: camera !== 'none',
    saved: Boolean(boardId),
    dirty: call('push_state', '') === 'unsaved',
    undo: undo === '1',
    redo: redo === '1',
    clipboard: held > 0,
    selected: count,
    anyLocked: locked > 0,
    allLocked: count > 0 && locked >= count,
    anyGroup: kinds.includes('group'),
    opaque: false,
  };
}

/** The four switches as `velm_set_snapping` reads two of them, from `velm_snap_settings`. */
function snapNow(mod) {
  if (typeof mod.velm_snap_settings !== 'function') return null;
  try {
    const [align, grid] = String(mod.velm_snap_settings()).trim().split(/\s+/);
    return { align: align === '1', grid: grid === '1' };
  } catch {
    return null;
  }
}

/**
 * Mount it all. `options` are `viewer.js`'s mount arguments plus `host` (the connection to the
 * page above, or `null`), `hosted`, `editable` and `item` (the item the address opened on).
 * Answers `{ run(id), palette(), minimap, presenter, settings, startView, unmount() }`.
 */
export function mountBoardExtras(mod, options = {}) {
  const doc = options.doc || document;
  const win = options.win || window;
  const {
    boardId = null,
    token = null,
    apiBase = '',
    blobBase = '',
    host = null,
    hosted = false,
    editable = false,
  } = options;
  const removers = [];
  const toast = (text, tone = '') => say(doc, text, tone);
  const base = resolveApiBase({ apiBase, blobBase }, win.location.href);
  const api = (path) => (base ? new URL(path, base).href : null);
  const framed = (() => {
    try {
      return win.parent !== win;
    } catch {
      return true;
    }
  })();
  const label = labelWith(shortcutLabel);
  const context = () => boardContext(mod, { boardId });

  // ── settings, and applying them to this board ─────────────────────────
  const settings = createSettings({ apiBase, blobBase, token, win });
  let linkPreviewsOn = true;
  /** The map, once mounted below; `quietMinimap` while a stored value (not a person) moves it. */
  let minimap = null;
  let quietMinimap = false;

  /** Put stored values on the board, saying nothing: nobody here just changed them. */
  const apply = (values) => {
    const now = snapNow(mod);
    if (now && typeof mod.velm_set_snapping === 'function'
      && (now.align !== values.align_objects || now.grid !== values.snap_to_grid)) {
      try {
        mod.velm_set_snapping(values.align_objects, values.snap_to_grid);
        // The wasm says the desktop's sentence for a change through the notice poll; this one
        // reports a change made elsewhere, so it is drained rather than shown twice.
        if (typeof mod.velm_take_tool_notice === 'function') mod.velm_take_tool_notice();
      } catch (error) {
        console.error(error);
      }
      try {
        win.localStorage.setItem(SNAP_KEY, JSON.stringify({ align: values.align_objects, grid: values.snap_to_grid }));
      } catch {
        /* storage refused: the switch still holds for this visit */
      }
    }
    if (values.link_previews !== linkPreviewsOn) {
      linkPreviewsOn = values.link_previews;
      // `viewer.js` stops `links.js`'s loop while this is off and starts a fresh one when it is
      // turned back on (VB2: velmd answers offline cards while off, and fetches nothing).
      win.dispatchEvent(new win.CustomEvent('velm:link-previews', { detail: { on: linkPreviewsOn } }));
    }
    if (minimap && minimap.shown !== values.minimap) {
      quietMinimap = true;
      minimap.show(values.minimap);
      quietMinimap = false;
    }
  };

  /**
   * Pages on this velmd that no one shell connects — two browser tabs, or two host windows each
   * with a shell of its own — hear of a change here over a `BroadcastChannel` named after the
   * server (never the token), and read the switches again; on a return to the page as well,
   * should a change have come from somewhere that cannot ring. Before this, the minimap shown
   * in one page stayed hidden in the other until a reload (QA-VELM2).
   */
  let siblings = null;
  try {
    siblings = typeof win.BroadcastChannel === 'function' ? new win.BroadcastChannel(`velm-settings ${base}`) : null;
  } catch {
    siblings = null;
  }
  const reread = () => {
    void settings.load().then(apply).catch(() => {});
  };
  if (siblings) {
    siblings.onmessage = reread;
    removers.push(() => siblings.close());
  }
  const onReturn = () => {
    if (win.document.visibilityState === 'visible') reread();
  };
  win.document.addEventListener('visibilitychange', onReturn);
  removers.push(() => win.document.removeEventListener('visibilitychange', onReturn));

  /** Tell the page above that a setting changed here, so every other tab and the host follow. */
  const announce = () => {
    if (host) host.post('velm:settings-changed', { values: settings.values, revision: settings.revision });
    if (siblings) siblings.postMessage('changed');
  };

  /** Change one switch: stored, applied here, announced. Answers the values, or throws. */
  const change = async (key, value) => {
    const values = await settings.set(key, value);
    apply(values);
    announce();
    return values;
  };

  // A board opens with the switches as the person left them — before this, at the defaults.
  void settings.load().then(apply).catch(() => {
    // An older velmd without the route: the desktop's defaults, and the context menu's own
    // `localStorage` copy of the two snapping switches, as before.
  });

  // ── the minimap ───────────────────────────────────────────────────────
  minimap = mountMinimap(mod, {
    doc,
    win,
    onToggle: (shown) => {
      refreshViewActions();
      if (quietMinimap) return;
      // The desktop keeps the choice (`persist_view`); a server without the route keeps none.
      settings.set('minimap', shown).then(announce).catch(() => {});
    },
  });
  if (minimap) {
    removers.push(addViewAction({
      id: 'minimap',
      label: 'Minimap',
      icon: ICONS.minimap,
      hint: label('Mod+Alt+M'),
      run: () => minimap.toggle(),
      pressed: () => minimap.shown,
      order: 10,
    }));
    removers.push(() => minimap.unmount());
  }

  // ── presentation ──────────────────────────────────────────────────────
  const presenter = mountPresentation(mod, {
    doc,
    win,
    say: toast,
    // A page with no host above it asks the browser for full screen; in a host, the host
    // decides — it hears `velm:presentation` and may go full screen itself.
    fullscreen: !framed,
    tell: (active) => {
      if (host) host.post('velm:presentation', { active });
    },
  });

  // ── the start view ────────────────────────────────────────────────────
  const startView = createStartView({ boardId, apiBase, blobBase, token, win });
  if (startView.available && !addressChoosesCamera(win.location.search)) {
    // The desktop opens a board at its start view (`actions.rs`, on open).
    startView.get()
      .then((camera) => {
        if (camera && typeof mod.velm_camera_set === 'function') {
          return untilFree(win, () => mod.velm_camera_set(camera[0], camera[1], camera[2]));
        }
        return null;
      })
      .catch(() => {});
  }

  // ── doors to the rest of the page ─────────────────────────────────────
  const libraryLink = () => {
    const back = doc.querySelector('a.velm-chrome-back');
    if (back && back.href) return back.href;
    const url = new URL('boards.html', win.location.href);
    const params = new URLSearchParams(win.location.search);
    if (params.get('token')) url.searchParams.set('token', params.get('token'));
    return url.href;
  };
  const showLibrary = () => {
    if (typeof win.velmShowLibrary === 'function') win.velmShowLibrary();
    else win.location.assign(libraryLink());
  };
  /**
   * The tab goes, as the desktop's *Close board*. `discard` after *Delete board…*: the edits
   * are already pushed, and the board is in Recently deleted, so the shell closes the tab without
   * pushing again (the desktop's `discard_board`); a plain close pushes first and asks before it
   * would lose an edit, as the tab's ✕ does.
   */
  const closeBoard = (sentence = '', { discard = false } = {}) => {
    if (host && framed) {
      const fields = {};
      if (sentence) fields.say = sentence;
      if (discard) fields.discard = true;
      host.post('velm:close-board', fields);
    } else {
      if (sentence) toast(sentence);
      win.location.assign(libraryLink());
    }
  };

  const flush = async (limit = 6000) => {
    if (typeof mod.push_now !== 'function' || typeof mod.push_state !== 'function') return true;
    const began = Date.now();
    for (;;) {
      let state = 'off';
      try {
        mod.push_now();
        state = mod.push_state();
      } catch {
        return false;
      }
      if (state === 'clean' || state === 'off') return true;
      if (Date.now() - began > limit) return false;
      await new Promise((resolve) => win.setTimeout(resolve, 100));
    }
  };

  const request = async (path, init = {}) => {
    const url = api(path);
    if (!url) throw new Error('This page has no server to ask.');
    let response;
    try {
      response = await win.fetch(url, { cache: 'no-store', ...init, headers: authHeaders(token, init.headers || {}) });
    } catch {
      throw new Error('The server could not be reached.');
    }
    return response;
  };
  const refusal = async (response, fallback) => {
    let words = '';
    try {
      words = (await response.text()).trim();
    } catch {
      /* no body */
    }
    if (words && words.length < 200) return words.charAt(0).toUpperCase() + words.slice(1).replace(/\.?$/, '.');
    return `${fallback} (${response.status}).`;
  };

  /** The library, as `GET /api/v1/library` answers it. */
  const readLibrary = async () => {
    const response = await request('api/v1/library');
    if (!response.ok) throw new Error(await refusal(response, 'Could not read the library'));
    return response.json();
  };
  let starred = null;
  let boardTitle = '';
  const learnBoard = (library) => {
    const row = library && Array.isArray(library.boards) ? library.boards.find((b) => b && b.id === boardId) : null;
    if (row) {
      starred = Boolean(row.starred);
      boardTitle = typeof row.title === 'string' ? row.title : boardTitle;
    }
  };
  if (boardId && base) readLibrary().then(learnBoard).catch(() => {});

  /** `library_api`'s read-modify-write, as the library page does it (`boards.js` `editFiling`). */
  const editFiling = async (operation) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const library = await readLibrary();
      learnBoard(library);
      const before = filingFromLibrary(library);
      let after;
      try {
        after = operation(before);
      } catch (error) {
        if (error instanceof FilingRefusal) throw new Error(error.message);
        throw error;
      }
      if (sameFiling(before, after)) return library;
      const headers = { 'content-type': 'application/json' };
      if (library.revision) headers['if-match'] = `"${library.revision}"`;
      const response = await request('api/v1/library', { method: 'POST', headers, body: JSON.stringify(filingBody(after)) });
      if (response.status === 409) continue;
      if (!response.ok) throw new Error(await refusal(response, 'The server refused that'));
      if (host) host.post('velm:library-changed');
      return library;
    }
    throw new Error('The library kept changing while this was being saved. Try again in a moment.');
  };

  const nameDialog = ({ title, value, confirm }) => new Promise((resolve) => {
    let answered = false;
    const field = el(doc, 'input', 'velm-io-field');
    field.type = 'text';
    field.value = value;
    field.setAttribute('aria-label', 'Board name');
    field.placeholder = 'Board name';
    field.maxLength = 500;
    const dialog = openDialog(doc, {
      title,
      onClose: () => {
        if (!answered) resolve(null);
      },
      onSubmit: () => submit(),
    });
    const submit = () => {
      const name = field.value.trim();
      if (!name) {
        dialog.setError('A board needs a name.');
        return;
      }
      answered = true;
      resolve(name);
      dialog.close(true);
    };
    dialog.body.append(field);
    dialog.actions.append(
      makeButton(doc, 'Cancel', { kind: 'quiet', onClick: () => dialog.close() }),
      makeButton(doc, confirm, { kind: 'primary', type: 'submit' }),
    );
    field.focus();
    field.select();
  });

  // ── the commands ──────────────────────────────────────────────────────
  /** Register a default: kept only while nobody else (arrange.js…) offers the command. */
  const offer = (id, handler) => {
    if (commandHandler(id)) return;
    removers.push(registerCommand(id, handler));
  };
  const has = (...names) => Boolean(exported(mod, ...names));
  const call = (names, ...args) => {
    const fn = exported(mod, ...names);
    if (!fn) return undefined;
    return fn(...args);
  };
  const editGate = (id) => (EDITS.has(id) && !editable ? READ_ONLY : true);
  const needs = (id, ...names) => () => {
    const gate = editGate(id);
    if (gate !== true) return gate;
    return has(...names) ? true : NOT_HERE;
  };

  /** Menu *Copy* / *Cut*'s path in `tools.js`: a `copy` event the page's own handler takes. */
  const copyThroughPage = () => {
    let taken = false;
    const watch = (event) => {
      taken = event.defaultPrevented;
    };
    win.addEventListener('copy', watch);
    try {
      const selection = typeof doc.getSelection === 'function' ? doc.getSelection() : null;
      if (selection && selection.rangeCount) selection.removeAllRanges();
      doc.execCommand('copy');
    } catch {
      /* an engine without it: the export still copies into the tab */
    } finally {
      win.removeEventListener('copy', watch);
    }
    return taken;
  };

  const runCommand = async (id) => {
    const command = byId(id);
    if (!command) return false;
    const handler = commandHandler(id);
    const answer = availability(command, context(), handler);
    if (answer !== true) {
      toast(answer);
      return false;
    }
    try {
      await handler.run();
    } catch (error) {
      toast(errorText(error), 'error');
    }
    return true;
  };

  const togglePalette = () => {
    openPalette(doc, {
      context,
      label,
      run: (command) => runCommand(command.id),
      checked: (command) => checkedOf(command.id),
    });
  };

  const checkedOf = (id) => {
    const values = settings.values;
    const snap = snapNow(mod);
    switch (id) {
      case 'ToggleMinimap': return minimap ? minimap.shown : null;
      case 'PresentationMode': return presenter ? presenter.active : null;
      case 'SnapToGrid': return snap ? snap.grid : values.snap_to_grid;
      case 'ToggleAlignObjects': return snap ? snap.align : values.align_objects;
      case 'ToggleLinkPreviews': return values.link_previews;
      case 'StarBoard': return starred;
      case 'TogglePropertiesPanel': {
        const toggle = doc.querySelector('.velm-inspect-toggle');
        return toggle ? toggle.getAttribute('aria-pressed') === 'true' : null;
      }
      default: return null;
    }
  };

  const openSettings = () => {
    // In a host that shows Velm's settings itself, the shell hands the request up (§9); the
    // shell answers `velm:show-settings` when it does not, and that opens Velm's own.
    if (host && framed) host.post('velm:open-settings', { section: 'velm' });
    else showSettingsDialog();
  };
  const showSettingsDialog = () => {
    openSettingsDialog(doc, settings, {
      onChange: (values) => {
        apply(values);
        announce();
      },
    });
  };

  const version = () => (typeof mod.velm_version === 'function' ? String(mod.velm_version()) : '');
  let build = '';
  win.fetch(new URL('version.txt', win.location.href).href, { cache: 'no-store' })
    .then((response) => (response.ok ? response.text() : ''))
    .then((text) => {
      const line = String(text || '').trim().split('\n')[0];
      if (/^[\w.+-]{1,64}$/.test(line)) build = line;
    })
    .catch(() => {});
  const server = () => {
    try {
      return base ? new URL(base).host : '';
    } catch {
      return '';
    }
  };

  // Board
  offer('NewBoard', {
    available: () => (base ? true : 'This page has no server to make a board on'),
    run: async () => {
      const name = await nameDialog({ title: 'New board', value: 'Untitled board', confirm: 'Create' });
      if (!name) return;
      const response = await request('api/v1/boards', {
        method: 'POST',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: name,
      });
      if (!response.ok) throw new Error(await refusal(response, 'Could not make the board'));
      const made = await response.json();
      if (host) host.post('velm:library-changed');
      openBoardElsewhere(win, { id: made.id, title: made.title }, { token });
    },
  });
  offer('OpenBoard', { run: showLibrary });
  offer('ImportFromMiro', {
    available: () => {
      const gate = editGate('ImportFromMiro');
      if (gate !== true) return gate;
      return win.velmImport && typeof win.velmImport.open === 'function' ? true : NOT_HERE;
    },
    run: () => win.velmImport.open(),
  });
  offer('Save', {
    keys: ['Mod+S'],
    available: () => (has('push_now') ? true : NOT_HERE),
    run: async () => {
      toast((await flush()) ? 'Saved' : 'Not saved yet — Velm keeps sending your edits');
    },
  });
  offer('StarBoard', {
    available: () => (boardId && base ? true : NOT_HERE),
    run: async () => {
      const library = await editFiling((filing) => setStarred(filing, boardId, !filing.starred.includes(boardId)));
      learnBoard(await readLibrary().catch(() => library));
      toast(starred ? `Starred “${boardTitle || 'this board'}”` : `“${boardTitle || 'This board'}” is no longer starred`);
    },
  });
  offer('DuplicateBoard', {
    available: () => (boardId && base ? true : NOT_HERE),
    run: async () => {
      await flush();
      const response = await request(`api/v1/boards/${encodeURIComponent(boardId)}/duplicate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) throw new Error(await refusal(response, 'Could not duplicate the board'));
      const made = await response.json();
      if (host) host.post('velm:library-changed');
      // The desktop opens the copy (`duplicate_board`).
      openBoardElsewhere(win, { id: made.id, title: made.title }, { token });
    },
  });
  for (const [id, format] of [['ExportPng', 'png'], ['ExportPdf', 'pdf'], ['ExportSvg', 'svg'], ['ExportCsv', 'csv'], ['ExportBackup', 'velm']]) {
    offer(id, {
      available: () => (win.velmExport && typeof win.velmExport.open === 'function' ? true : NOT_HERE),
      run: () => win.velmExport.open({ format }),
    });
  }
  offer('BoardHistory', {
    available: () => (win.velmHistory && typeof win.velmHistory.open === 'function' ? true : NOT_HERE),
    run: () => win.velmHistory.open(),
  });
  offer('DeleteBoard', {
    available: () => (boardId && base ? true : NOT_HERE),
    run: async () => {
      await flush();
      await editFiling((filing) => trash(filing, boardId, Math.round(Date.now() / 1000)));
      // The desktop's sentence, and the tab goes (`LibraryEvent::Delete`).
      closeBoard(`“${boardTitle || 'The board'}” moved to Recently deleted`, { discard: true });
    },
  });
  offer('CloseBoard', { run: () => closeBoard() });

  // Edit
  offer('Undo', { available: needs('Undo', 'velm_undo'), run: () => call(['velm_undo']) });
  offer('Redo', { available: needs('Redo', 'velm_redo'), run: () => call(['velm_redo']) });
  offer('CommandPalette', { run: togglePalette });
  offer('Find', {
    run: () => {
      if (win.velmFind && typeof win.velmFind.open === 'function') {
        win.velmFind.open();
        return;
      }
      // `find.js` binds ⌘F on the window; the same chord, raised here, opens its panel.
      const mac = isMacPlatform(win.navigator);
      win.dispatchEvent(new win.KeyboardEvent('keydown', {
        key: 'f', code: 'KeyF', metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true,
      }));
    },
  });
  offer('Cut', {
    available: needs('Cut', 'cut_selection'),
    run: () => {
      copyThroughPage();
      call(['cut_selection']);
    },
  });
  offer('Copy', {
    available: () => (has('copy_selection') ? true : NOT_HERE),
    run: () => {
      if (!copyThroughPage()) call(['copy_selection']);
    },
  });
  offer('Paste', { available: needs('Paste', 'paste'), run: () => call(['paste']) });
  offer('Duplicate', { available: needs('Duplicate', 'duplicate_selection'), run: () => call(['duplicate_selection']) });
  offer('Delete', {
    available: needs('Delete', 'velm_delete_selection', 'delete_selection'),
    run: () => call(['velm_delete_selection', 'delete_selection']),
  });
  offer('SelectAll', {
    available: () => (has('velm_select_all', 'select_all') ? true : NOT_HERE),
    run: () => call(['velm_select_all', 'select_all']),
  });
  // The four depth verbs are `arrange.js`'s (VP-ARRANGE, 19:15): it runs the desktop's rules
  // (locked items skipped, one step past one sibling) and is mounted on every board this tab can
  // edit. On one it cannot, nobody runs them, and the palette says why rather than "not here".
  if (!editable) {
    for (const id of ['BringToFront', 'BringForward', 'SendBackward', 'SendToBack']) {
      offer(id, { available: () => READ_ONLY, run: () => {} });
    }
  }
  offer('Lock', { available: needs('Lock', 'style_selection'), run: () => call(['style_selection'], JSON.stringify({ locked: true })) });
  offer('Unlock', { available: needs('Unlock', 'style_selection'), run: () => call(['style_selection'], JSON.stringify({ locked: false })) });

  // View
  const cssZoom = () => {
    const fields = String(exported(mod, 'camera_report') ? mod.camera_report() : '').split(' ');
    const zoom = Number.parseFloat(fields.length > 3 ? fields[3] : fields[0]);
    return Number.isFinite(zoom) && zoom > 0 ? zoom : null;
  };
  offer('ZoomIn', { available: () => (has('zoom_by') ? true : NOT_HERE), run: () => mod.zoom_by(ZOOM_STEP) });
  offer('ZoomOut', { available: () => (has('zoom_by') ? true : NOT_HERE), run: () => mod.zoom_by(1 / ZOOM_STEP) });
  offer('ZoomToFit', { keys: ['Mod+Shift+1', '0'], available: () => (has('fit_board') ? true : NOT_HERE), run: () => mod.fit_board() });
  offer('ZoomActualSize', {
    available: () => (has('zoom_by', 'camera_report') ? true : NOT_HERE),
    run: async () => {
      // 100% is a CSS pixel per world unit — Miro's 100%, the readout's — as the desktop's
      // `zoom_to_readable(1.0)` is a point per world unit.
      const zoom = await untilFree(win, () => {
        const value = cssZoom();
        return value === null ? 'busy' : value;
      });
      if (typeof zoom === 'number') mod.zoom_by(1 / zoom);
    },
  });
  offer('SnapToGrid', {
    available: () => (has('velm_set_snapping', 'velm_snap_settings') ? true : NOT_HERE),
    run: async () => {
      const now = snapNow(mod);
      if (!now) return;
      // Through the wasm first, so the desktop's sentence comes up from its notice poll.
      mod.velm_set_snapping(now.align, !now.grid);
      try {
        win.localStorage.setItem(SNAP_KEY, JSON.stringify({ align: now.align, grid: !now.grid }));
      } catch {
        /* storage refused */
      }
      await change('snap_to_grid', !now.grid).catch(() => {});
    },
  });
  if (minimap) offer('ToggleMinimap', { keys: ['Mod+Alt+M'], run: () => minimap.toggle() });
  offer('TogglePropertiesPanel', {
    keys: ['Mod+Alt+P'],
    available: () => (doc.querySelector('.velm-inspect-toggle') ? true : NOT_HERE),
    run: () => doc.querySelector('.velm-inspect-toggle').click(),
  });
  /** The cards *Fill in link cards* has asked for in this tab, by `links.js`'s dedup key. */
  const askedForLinks = new Set();
  offer('FetchLinkPreviews', {
    available: () => {
      const gate = editGate('FetchLinkPreviews');
      if (gate !== true) return gate;
      return has('velm_link_targets', 'velm_link_fill') && base ? true : NOT_HERE;
    },
    run: async () => {
      if (!settings.values.link_previews) {
        toast('Link previews are off — turn them on in Settings');
        return;
      }
      // The desktop's `fetch_link_previews`: every card in the selection (or on the board),
      // filled or not, each asked once a session — its `links.request` dedup, here `askedForLinks`.
      const text = await untilFree(win, () => mod.velm_link_targets());
      const cards = parseJson(String(text), null);
      if (!Array.isArray(cards)) throw new Error(BUSY);
      if (!cards.length) {
        toast('No link cards here to fill in');
        return;
      }
      const wants = cards.filter((card) => !askedForLinks.has(seenKey(card)));
      if (!wants.length) {
        toast('Every card here has already been asked for');
        return;
      }
      for (const want of wants) askedForLinks.add(seenKey(want));
      toast(`Fetching ${wants.length} link${wants.length === 1 ? '' : 's'}`);
      const root = base.replace(/\/+$/, '');
      const answers = [];
      // Three at a time, the desktop's pace.
      let next = 0;
      const worker = async () => {
        while (next < wants.length) {
          const want = wants[next];
          next += 1;
          try {
            const response = await win.fetch(previewUrl(root, want.url, want.image), { cache: 'no-store', headers: authHeaders(token) });
            if (response.ok) answers.push(answerFor(want, await response.json()));
          } catch {
            /* one card that could not be asked stays as it was */
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!answers.length) return;
      const result = await untilFree(win, () => mod.velm_link_fill(JSON.stringify(answers)), 5000);
      if (result && result !== 'busy') toast(String(result), 'error');
    },
  });
  offer('GoToStartView', {
    available: () => (has('velm_camera_set', 'fit_board') ? true : NOT_HERE),
    run: () => startView.go(mod),
  });
  offer('SetStartView', {
    available: () => (startView.available ? true : 'Save the board first, so there is something to remember the view against'),
    run: async () => toast(await startView.here(mod)),
  });
  if (presenter) offer('PresentationMode', { keys: ['Mod+Shift+P'], run: () => presenter.toggle() });

  // Preferences
  offer('ToggleTranslucency', {
    available: () => 'A browser draws this page’s panels, so there is no translucency to turn on here',
    run: () => {},
  });
  offer('ToggleAlignObjects', {
    available: () => (has('velm_set_snapping', 'velm_snap_settings') ? true : NOT_HERE),
    run: async () => {
      const now = snapNow(mod);
      if (!now) return;
      mod.velm_set_snapping(!now.align, now.grid);
      try {
        win.localStorage.setItem(SNAP_KEY, JSON.stringify({ align: !now.align, grid: now.grid }));
      } catch {
        /* storage refused */
      }
      await change('align_objects', !now.align).catch(() => {});
    },
  });
  offer('ToggleLinkPreviews', {
    available: () => (base ? true : NOT_HERE),
    run: async () => {
      const on = !settings.values.link_previews;
      await change('link_previews', on);
      toast(on ? LINKS_ON : LINKS_OFF);
    },
  });
  offer('OpenSettings', { keys: ['Mod+,'], run: openSettings });
  offer('KeyboardShortcuts', { run: () => openShortcuts(doc, { label }) });
  offer('Documentation', { run: () => openDocumentation(doc, { open: (url) => win.open(url, '_blank', 'noopener,noreferrer') }) });
  offer('About', { run: () => openAbout(doc, { version: version(), build, server: server() }) });

  // ── the Board menu ────────────────────────────────────────────────────
  const row = (id, order, extra = {}) => {
    const command = byId(id);
    const key = OWN_KEYS.find(([owner]) => owner === id);
    removers.push(addBoardAction({
      id: `vp-${id}`,
      label: command.label,
      hint: key ? label(key[1]) : '',
      order,
      run: () => void runCommand(id),
      ...extra,
    }));
  };
  row('CommandPalette', 60, { separator: true });
  if (presenter) row('PresentationMode', 62);
  row('GoToStartView', 64);
  row('SetStartView', 65);
  row('OpenSettings', 80, { separator: true });
  row('KeyboardShortcuts', 82);
  row('Documentation', 84);
  row('About', 86);

  // ── the keys ──────────────────────────────────────────────────────────
  const mac = isMacPlatform(win.navigator);
  const onKey = (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    // A dialog owns the keyboard (the palette has its own ⌘K) — except that ⇧⌘P, pressed
    // while presenting, leaves, as the desktop's toggle does.
    const open = doc.querySelector('dialog[open]');
    const presenting = Boolean(open && open.classList.contains('velm-present'));
    if (open && !presenting) return;
    for (const [id, spec] of OWN_KEYS) {
      if (presenting && id !== 'PresentationMode') continue;
      if (!chordMatches(spec, event, mac)) continue;
      // A key whose command does not run here is left to the browser, not swallowed.
      const handler = commandHandler(id);
      if (!handler) return;
      event.preventDefault();
      event.stopPropagation();
      void runCommand(id);
      return;
    }
  };
  win.addEventListener('keydown', onKey, true);
  removers.push(() => win.removeEventListener('keydown', onKey, true));

  // *Align objects* / *Snap to grid* flipped from the board's own menu (`tools.js`): stored.
  const onSnapping = (event) => {
    const detail = event.detail || {};
    const values = settings.values;
    if (typeof detail.align === 'boolean' && detail.align !== values.align_objects) {
      change('align_objects', detail.align).catch(() => {});
    }
    if (typeof detail.grid === 'boolean' && detail.grid !== values.snap_to_grid) {
      change('snap_to_grid', detail.grid).catch(() => {});
    }
  };
  win.addEventListener('velm:snapping', onSnapping);
  removers.push(() => win.removeEventListener('velm:snapping', onSnapping));

  // ── the page above ────────────────────────────────────────────────────
  if (host) {
    removers.push(host.on('velm:end-presentation', () => {
      if (presenter) presenter.stop();
    }));
    removers.push(host.on('velm:run-command', (data) => {
      if (typeof data.id === 'string') void runCommand(data.id);
    }));
    removers.push(host.on('velm:settings-changed', (data) => {
      if (data && data.values && typeof data.values === 'object') {
        settings.adopt(data.values, typeof data.revision === 'string' ? data.revision : '');
        apply(settings.values);
      }
    }));
    removers.push(host.on('velm:show-settings', () => showSettingsDialog()));
  }

  // A test harness's handle, with `?debug=1` only: what is open, never a way to change it.
  if (new URLSearchParams(win.location.search).get('debug') === '1') {
    win.velmExtras = Object.freeze({
      context,
      settings: () => settings.values,
      minimap: () => (minimap ? { shown: minimap.shown, visible: minimap.visible } : null),
      presenting: () => (presenter ? { active: presenter.active, slide: presenter.slide, deck: presenter.deck } : null),
      starred: () => starred,
    });
  }

  return {
    run: runCommand,
    palette: togglePalette,
    minimap,
    presenter,
    settings,
    startView,
    unmount() {
      if (presenter) presenter.stop();
      while (removers.length) {
        try {
          removers.pop()();
        } catch {
          /* already gone */
        }
      }
    },
  };
}
