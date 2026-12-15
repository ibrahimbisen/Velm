// The shell's half of the palette, presentation and settings (protocol.md §9): what the board
// tabs say about them goes up to the host, what the host says comes down to the tabs, and the
// library — the tab that is not a board — gets ⌘K, the shortcut sheet, *About* and
// *Documentation* too.
//
// Mounted by `shell.js` once it has booted (`mountShellExtras(window, document)`); it reads
// `window.velmShell` (`tabs`, `active`, `library`, `host`, `hosted`, `postToTab`, `closeTab`,
// `activate`, `openTab`). Every message here has already passed `embed.js` `readMessage`
// (the envelope, the sender's frame, this origin) before it reaches this file.
//
//   tab → shell   velm:presentation {active}   strip hidden while a tab presents; → host
//                 velm:settings-changed {values, revision}   → every other tab; → host velm:settings
//                 velm:open-settings           → host (it shows them) or back: velm:show-settings
//                 velm:close-board {say?, discard?}  the tab closes, as the desktop's Close board
//                 velm:library-changed         the library reads itself again
//   host → shell  velm:end-presentation        → the tab in front
//                 velm:get-settings            → velm:settings
//                 velm:set-setting {key, value} → stored; → every tab; → velm:settings
//                 velm:run-command {id}        → the tab in front, or the library's own;
//                                                ImportFromMiro always the library's (it shows it)

import { COMMANDS, VERSION, chordMatches, isMacPlatform, labelWith, registerCommand, NOT_HERE } from './commands.js';
import { openAbout, openDocumentation, openPalette, openShortcuts } from './palette.js';
import { createSettings, isSettingChange, openSettingsDialog, settingsMessage } from './settings.js';
import { shortcutLabel } from './chrome.js';

const STYLE_ID = 'velm-shell-extras-style';
const CSS = `
html[data-velm-presenting-tab] .velm-tabs { display: none !important; }
.velm-shell-toast {
  position: fixed; left: 50%; bottom: max(var(--velm-inset), env(safe-area-inset-bottom));
  transform: translateX(-50%); z-index: var(--velm-layer-toast, 60);
  max-width: min(480px, calc(100vw - 32px)); box-sizing: border-box;
  padding: var(--velm-space-2) var(--velm-space-4); border-radius: var(--velm-radius-md);
  background: var(--velm-float); color: var(--velm-text);
  box-shadow: 0 0 0 1px var(--velm-edge), var(--velm-shadow-float);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
}
.velm-shell-toast[hidden] { display: none; }
`;

const TOAST_MS = 4000;

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).append(style);
}

/** The commands the library can run with no board in front; the rest say "Open a board first". */
export const LIBRARY_COMMANDS = Object.freeze([
  'NewBoard', 'OpenBoard', 'ImportFromMiro', 'CommandPalette', 'OpenSettings', 'KeyboardShortcuts',
  'Documentation', 'About', 'ToggleLinkPreviews', 'ToggleAlignObjects', 'ToggleTranslucency',
]);

/** What the library's palette sees: no board, so every board command keeps its own reason. */
export const LIBRARY_CONTEXT = Object.freeze({
  board: false, saved: false, dirty: false, undo: false, redo: false, clipboard: false,
  selected: 0, anyLocked: false, allLocked: false, anyGroup: false, opaque: false,
});

async function shellReady(win) {
  for (let tries = 0; tries < 200; tries += 1) {
    if (win.velmShell) return win.velmShell;
    await new Promise((resolve) => win.setTimeout(resolve, 10));
  }
  return null;
}

/** Mount the shell's half. Answers `{ settings(), unmount() }`, or `null` with no shell. */
export async function mountShellExtras(win = window, doc = document) {
  const shell = await shellReady(win);
  if (!shell) return null;
  ensureStyle(doc);
  const host = shell.host;
  const hosted = Boolean(shell.hosted && host);
  let settingsHost = false;
  const removers = [];

  // ── a passing sentence on the library ─────────────────────────────────
  const toastNode = doc.createElement('div');
  toastNode.className = 'velm-shell-toast';
  toastNode.setAttribute('role', 'status');
  toastNode.hidden = true;
  doc.body.append(toastNode);
  let toastTimer = 0;
  const toast = (text) => {
    if (!text) return;
    toastNode.textContent = String(text);
    toastNode.hidden = false;
    win.clearTimeout(toastTimer);
    toastTimer = win.setTimeout(() => {
      toastNode.hidden = true;
    }, TOAST_MS);
  };

  // ── the settings store, against whichever server the shell is talking to ──
  let store = null;
  let storeBase = '';
  const settings = () => {
    let base = '';
    let token = null;
    if (hosted && host.connection) {
      base = host.connection.base || '';
    } else if (shell.library && shell.library.server) {
      base = shell.library.server.base || '';
      token = shell.library.token || null;
    }
    if (!base) return null;
    if (!store || storeBase !== base) {
      // In a host `embed.js` signs every request under the API base, so no token is passed.
      store = createSettings({ apiBase: base, token, win });
      storeBase = base;
    }
    return store;
  };
  const tellHost = () => {
    const s = settings();
    if (hosted && s) host.post('velm:settings', settingsMessage(s.values, s.revision, win.navigator));
  };
  const tellTabs = (except = null) => {
    const s = settings();
    if (!s) return;
    for (const tab of shell.tabs) {
      if (tab.id === except) continue;
      shell.postToTab(tab.id, 'velm:settings-changed', { values: s.values, revision: s.revision });
    }
  };

  // ── tabs → here ───────────────────────────────────────────────────────
  const onTab = (event) => {
    const detail = event.detail || {};
    const tab = detail.tab;
    const data = detail.data || {};
    switch (data.type) {
      case 'velm:presentation': {
        const active = data.active === true;
        if (active) doc.documentElement.setAttribute('data-velm-presenting-tab', '');
        else doc.documentElement.removeAttribute('data-velm-presenting-tab');
        if (hosted) host.post('velm:presentation', { active, board: tab });
        break;
      }
      case 'velm:settings-changed': {
        const s = settings();
        if (s && data.values && typeof data.values === 'object') {
          s.adopt(data.values, typeof data.revision === 'string' ? data.revision : '');
        }
        tellTabs(tab);
        tellHost();
        break;
      }
      case 'velm:open-settings':
        if (hosted && settingsHost) host.post('velm:open-settings', { section: 'velm' });
        else shell.postToTab(tab, 'velm:show-settings', {});
        break;
      case 'velm:close-board':
        if (typeof data.say === 'string') toast(data.say.slice(0, 300));
        // A plain *Close board* pushes and asks first, as the tab's ✕; after *Delete board…*
        // (`discard`) the board has pushed and is in Recently deleted, so it just goes.
        void shell.closeTab(tab, { flush: data.discard !== true });
        if (shell.library && typeof shell.library.refresh === 'function') void shell.library.refresh();
        break;
      case 'velm:library-changed':
        if (shell.library && typeof shell.library.refresh === 'function') void shell.library.refresh();
        break;
      default:
        break;
    }
  };
  win.addEventListener('velm:tab-message', onTab);
  removers.push(() => win.removeEventListener('velm:tab-message', onTab));

  // ── the library's own commands ────────────────────────────────────────
  const label = labelWith(shortcutLabel);
  let build = '';
  win.fetch(new URL('version.txt', win.location.href).href, { cache: 'no-store' })
    .then((response) => (response.ok ? response.text() : ''))
    .then((text) => {
      const line = String(text || '').trim().split('\n')[0];
      if (/^[\w.+-]{1,64}$/.test(line)) build = line;
    })
    .catch(() => {});
  const canImport = () => Boolean(shell.library && typeof shell.library.openImport === 'function');
  const importFromMiro = async () => {
    if (!canImport()) throw new Error(NOT_HERE);
    shell.activate(null);
    if (!(await shell.library.openImport())) throw new Error('The library has not reached its server yet.');
  };
  const openSettings = () => {
    if (hosted && settingsHost) {
      host.post('velm:open-settings', { section: 'velm' });
      return;
    }
    const s = settings();
    if (!s) {
      toast('The library has not reached its server yet.');
      return;
    }
    openSettingsDialog(doc, s, {
      onChange: () => { tellTabs(); tellHost(); },
      onImport: canImport() ? () => importFromMiro() : null,
    });
  };
  const flip = async (key, sentence) => {
    const s = settings();
    if (!s) throw new Error('The library has not reached its server yet.');
    if (!s.loaded) await s.load();
    const values = await s.set(key, !s.values[key]);
    tellTabs();
    tellHost();
    if (sentence) toast(sentence(values[key]));
  };
  const server = () => {
    try {
      return storeBase ? new URL(storeBase).host : '';
    } catch {
      return '';
    }
  };
  const handlers = {
    NewBoard: () => {
      // The library's own *New board*, which names it and opens it in a tab.
      const button = doc.getElementById('velm-new-board');
      if (button && !button.hidden && !button.disabled) button.click();
      else if (shell.library && typeof shell.library.createBoard === 'function') {
        void shell.library.createBoard('Untitled board').then((made) => {
          if (made && made.id) shell.openTab({ id: made.id, title: made.title });
          else if (made && made.error) toast(made.error);
        });
      }
    },
    OpenBoard: () => shell.activate(null),
    ImportFromMiro: importFromMiro,
    CommandPalette: () => palette(),
    OpenSettings: openSettings,
    KeyboardShortcuts: () => openShortcuts(doc, { label }),
    Documentation: () => openDocumentation(doc, { open: (url) => win.open(url, '_blank', 'noopener,noreferrer') }),
    About: () => openAbout(doc, { version: VERSION, build, server: server() }),
    ToggleLinkPreviews: () => flip('link_previews', (on) => (on
      ? 'Link previews on — cards will fetch their own titles and pictures'
      : 'Link previews off — cards keep the title and site they already have')),
    ToggleAlignObjects: () => flip('align_objects', (on) => (on
      ? 'Align objects on — hold ⌘ while dragging to place something freely'
      : 'Align objects off — nothing will snap to anything')),
  };
  for (const [id, run] of Object.entries(handlers)) {
    const entry = { run };
    if (id === 'NewBoard') entry.available = () => (shell.library ? true : NOT_HERE);
    if (id === 'ImportFromMiro') entry.available = () => (canImport() ? true : NOT_HERE);
    removers.push(registerCommand(id, entry));
  }
  removers.push(registerCommand('ToggleTranslucency', {
    available: () => 'A browser draws this page’s panels, so there is no translucency to turn on here',
    run: () => {},
  }));

  const runHere = async (id) => {
    const command = COMMANDS.find((candidate) => candidate.id === id);
    if (!command) return;
    const run = handlers[id];
    if (!run || command.gates.some(([gate]) => gate === 'board')) {
      toast(command.gates.length ? command.gates[0][1] : NOT_HERE);
      return;
    }
    try {
      await run();
    } catch (error) {
      toast(error && error.message ? error.message : String(error));
    }
  };
  const palette = () => {
    openPalette(doc, {
      context: () => LIBRARY_CONTEXT,
      label,
      run: (command) => runHere(command.id),
      checked: (command) => {
        const s = store;
        if (!s || !s.loaded) return null;
        if (command.id === 'ToggleLinkPreviews') return s.values.link_previews;
        if (command.id === 'ToggleAlignObjects') return s.values.align_objects;
        return null;
      },
    });
  };

  // ⌘K and the other library-level chords, only while the library is in front: a board tab's
  // keys go to the tab's frame, not to this document.
  const mac = isMacPlatform(win.navigator);
  const onKey = (event) => {
    if (event.defaultPrevented || shell.active !== null) return;
    if (doc.querySelector('dialog[open]')) return;
    const chords = [['CommandPalette', 'Mod+K'], ['OpenSettings', 'Mod+,']];
    for (const [id, spec] of chords) {
      if (!chordMatches(spec, event, mac)) continue;
      event.preventDefault();
      event.stopPropagation();
      void runHere(id);
      return;
    }
  };
  win.addEventListener('keydown', onKey, true);
  removers.push(() => win.removeEventListener('keydown', onKey, true));

  // ── host → here ───────────────────────────────────────────────────────
  if (hosted) {
    const front = () => shell.active;
    host.ready.then(({ init }) => {
      if (init && init.settings === 'host') settingsHost = true;
      const s = settings();
      if (s) s.load().then(tellHost).catch(() => {});
    }).catch(() => {});
    removers.push(host.on('velm:init', (data) => {
      // The raw message, so a host that says `settings: "host"` is heard even by an `embed.js`
      // whose `readInit` does not carry the field.
      settingsHost = data.settings === 'host';
    }));
    removers.push(host.on('velm:end-presentation', () => {
      doc.documentElement.removeAttribute('data-velm-presenting-tab');
      for (const tab of shell.tabs) shell.postToTab(tab.id, 'velm:end-presentation', {});
    }));
    removers.push(host.on('velm:get-settings', () => {
      const s = settings();
      if (!s) return;
      s.load().then(tellHost).catch((error) => {
        host.post('velm:settings', { ...settingsMessage(s.values, s.revision, win.navigator), error: String(error.message || error) });
      });
    }));
    removers.push(host.on('velm:set-setting', (data) => {
      const s = settings();
      if (!s) return;
      if (!isSettingChange(data.key, data.value)) {
        host.post('velm:settings', { ...settingsMessage(s.values, s.revision, win.navigator), error: 'That is not a setting.' });
        return;
      }
      s.set(data.key, data.value)
        .then(() => {
          tellTabs();
          tellHost();
        })
        .catch((error) => {
          host.post('velm:settings', { ...settingsMessage(s.values, s.revision, win.navigator), error: String(error.message || error) });
        });
    }));
    removers.push(host.on('velm:run-command', (data) => {
      if (typeof data.id !== 'string' || !COMMANDS.some((command) => command.id === data.id)) return;
      const tab = data.id === 'ImportFromMiro' ? null : front();
      if (tab) shell.postToTab(tab, 'velm:run-command', { id: data.id });
      else void runHere(data.id);
    }));
  }

  return {
    settings,
    get settingsHost() { return settingsHost; },
    unmount() {
      while (removers.length) {
        try {
          removers.pop()();
        } catch {
          /* already gone */
        }
      }
      toastNode.remove();
    },
  };
}
