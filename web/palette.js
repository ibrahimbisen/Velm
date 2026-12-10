// The command palette (⌘K), the keyboard-shortcut sheet, *About Velm* and *Documentation* —
// the desktop's (`vellum-ui` `command_palette.rs`; `vellum-app` `actions.rs`
// `shortcut_reference`, `about`, `documentation`), drawn with the page's own dialog kit.
//
// The palette is the desktop's, row for row: every command in the table, its menu trail, its key
// as this page binds it; the query matched word by word against the label and the trail; the
// rows that can run first; a greyed row saying why it cannot (the desktop's sentence); ↑ ↓ move
// over the rows that can run, wrapping; Enter runs; Esc or a press outside closes; ⌘K again
// closes. It opens cleared. One thing is added: when no row matches word by word, a
// subsequence match is tried (`commands.js` `searchCommands`), so a typo still finds its row.

import {
  DOCS_BASE,
  DOCUMENTS,
  aboutText,
  nextEnabled,
  searchCommands,
  shortcutSections,
  trail,
  webKeys,
} from './commands.js';
import { el, makeButton, openDialog } from './export.js';

const STYLE_ID = 'velm-palette-style';
const CSS = `
.velm-palette {
  width: min(560px, calc(100vw - 32px));
  max-height: min(520px, calc(100vh - 96px));
  margin: max(48px, 12vh) auto auto;
  box-sizing: border-box;
  padding: 0; border: 0;
  border-radius: var(--velm-radius-lg);
  background: var(--velm-surface-raised);
  box-shadow: 0 0 0 1px var(--velm-edge), var(--velm-shadow-float);
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  overflow: hidden;
}
.velm-palette[open] { display: flex; flex-direction: column; }
.velm-palette::backdrop { background: var(--velm-scrim); }
.velm-palette-field {
  flex: none; box-sizing: border-box; width: 100%; min-height: calc(var(--velm-control) + var(--velm-space-4));
  margin: 0; padding: 0 var(--velm-space-4); border: 0; border-bottom: 1px solid var(--velm-border);
  background: transparent; color: var(--velm-text); font: inherit; font-size: var(--velm-size-emphasis);
}
.velm-palette-field::placeholder { color: var(--velm-text-dim); }
.velm-palette-field:focus { outline: none; }
.velm-palette-list { flex: 1 1 auto; overflow-y: auto; margin: 0; padding: var(--velm-space-1); list-style: none; }
.velm-palette-row {
  display: grid; grid-template-columns: 1fr auto; align-items: center; column-gap: var(--velm-space-3);
  min-height: var(--velm-row); padding: var(--velm-space-1) var(--velm-space-3);
  border-radius: var(--velm-radius-sm); cursor: default;
}
.velm-palette-row[aria-selected="true"] { background: var(--velm-selected); }
@media (hover: hover) { .velm-palette-row:not([aria-disabled="true"]):not([aria-selected="true"]):hover { background: var(--velm-hover); } }
.velm-palette-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.velm-palette-row[aria-selected="true"] .velm-palette-name { color: var(--velm-accent-text); font-weight: var(--velm-weight-medium); }
.velm-palette-trail { color: var(--velm-text-muted); font-size: var(--velm-size-meta); }
.velm-palette-key {
  grid-row: 1 / span 2; grid-column: 2; color: var(--velm-text-secondary);
  font-size: var(--velm-size-meta); font-variant-numeric: tabular-nums; white-space: nowrap;
}
.velm-palette-why { grid-column: 1; color: var(--velm-text-dim); font-size: var(--velm-size-meta); }
.velm-palette-row[aria-disabled="true"] .velm-palette-name { color: var(--velm-text-dim); }
.velm-palette-check { color: var(--velm-accent-text); margin-left: var(--velm-space-2); }
.velm-palette-empty { margin: 0; padding: var(--velm-space-4); color: var(--velm-text-muted); text-align: center; }
/* Newspaper columns, each section kept whole: a section is as tall as its own rows (a grid
   stretched every table to the tallest one's height and spread its rows over it), and a column
   is as wide as the sheet allows rather than as wide as its longest unbroken line. */
.velm-sheet { columns: 250px; column-gap: var(--velm-space-6); }
.velm-sheet table {
  width: 100%; border-collapse: collapse; table-layout: auto;
  break-inside: avoid; margin: 0 0 var(--velm-space-4);
}
.velm-sheet caption {
  text-align: left; padding: 0 0 var(--velm-space-1);
  color: var(--velm-text-muted); font-size: var(--velm-size-caption);
  font-weight: var(--velm-weight-semibold); letter-spacing: var(--velm-tracking-caps); text-transform: uppercase;
}
.velm-sheet th, .velm-sheet td { padding: 3px 0; vertical-align: top; text-align: left; font-weight: var(--velm-weight-regular); }
.velm-sheet th { color: var(--velm-text); overflow-wrap: anywhere; }
.velm-sheet td { padding-left: var(--velm-space-3); color: var(--velm-text-secondary); text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
/* The mouse section's right-hand side is a sentence, not a chord: it wraps inside its column. */
.velm-sheet table[data-prose] th { width: 45%; }
.velm-sheet table[data-prose] td { white-space: normal; }
.velm-about { margin: 0; white-space: pre-line; overflow-wrap: anywhere; }
.velm-docs { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--velm-space-2); }
.velm-docs a { color: var(--velm-accent-text); text-decoration: none; font-weight: var(--velm-weight-medium); }
.velm-docs a:hover { text-decoration: underline; }
.velm-docs a:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; border-radius: var(--velm-radius-xs); }
.velm-docs span { display: block; color: var(--velm-text-muted); font-size: var(--velm-size-meta); }
`;

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).append(style);
}

let serial = 0;

/**
 * Open the palette. `context()` answers the board's state (`commands.js` `EMPTY_CONTEXT`'s
 * shape), asked as the palette opens and after every keystroke; `label(spec)` spells a key;
 * `run(command)` runs a row; `checked(command)` answers whether a toggle is on, for the tick
 * the desktop draws beside one. Answers `{ close, node }`, or the open palette's `close` when
 * one is already up — ⌘K a second time closes it, as on the desktop.
 */
export function openPalette(doc, { context, label, run, checked = () => null, onClose = null }) {
  ensureStyle(doc);
  const existing = doc.querySelector('dialog.velm-palette');
  if (existing) {
    existing.dispatchEvent(new (doc.defaultView || globalThis).Event('velm-palette-close'));
    return null;
  }
  const opener = doc.activeElement;
  const dialog = el(doc, 'dialog', 'velm-palette');
  dialog.setAttribute('aria-label', 'Commands');
  const field = el(doc, 'input', 'velm-palette-field');
  field.type = 'text';
  field.placeholder = 'Type a command';
  field.setAttribute('aria-label', 'Type a command');
  field.setAttribute('role', 'combobox');
  field.setAttribute('aria-expanded', 'true');
  field.setAttribute('aria-autocomplete', 'list');
  field.autocomplete = 'off';
  field.spellcheck = false;
  const list = el(doc, 'ul', 'velm-palette-list');
  serial += 1;
  list.id = `velm-palette-list-${serial}`;
  list.setAttribute('role', 'listbox');
  field.setAttribute('aria-controls', list.id);
  dialog.append(field, list);
  doc.body.append(dialog);

  const state = { rows: [], highlight: -1, closed: false };

  const close = () => {
    if (state.closed) return;
    state.closed = true;
    try {
      if (dialog.open) dialog.close();
    } catch {
      /* closed already */
    }
    dialog.remove();
    if (onClose) onClose();
    if (opener && typeof opener.focus === 'function' && opener.isConnected) {
      try {
        opener.focus({ preventScroll: true });
      } catch {
        /* nothing to go back to */
      }
    }
  };

  const choose = (index) => {
    const row = state.rows[index];
    if (!row || row.available !== true) return;
    close();
    // After the palette is gone, so a command that opens a dialog of its own (Export…,
    // Settings…) gets the keyboard, and one that reads the selection reads the board's.
    Promise.resolve().then(() => run(row.command));
  };

  const mark = () => {
    for (const [index, node] of [...list.children].entries()) {
      const on = index === state.highlight;
      node.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) {
        field.setAttribute('aria-activedescendant', node.id);
        node.scrollIntoView({ block: 'nearest' });
      }
    }
    if (state.highlight < 0) field.removeAttribute('aria-activedescendant');
  };

  const draw = () => {
    const ctx = context();
    const { rows } = searchCommands(field.value, ctx);
    state.rows = rows;
    list.textContent = '';
    if (!rows.length) {
      list.append(el(doc, 'li', 'velm-palette-empty', 'No command by that name'));
      state.highlight = -1;
      mark();
      return;
    }
    rows.forEach((row, index) => {
      const item = el(doc, 'li', 'velm-palette-row');
      item.id = `${list.id}-${index}`;
      item.setAttribute('role', 'option');
      item.dataset.command = row.command.id;
      const name = el(doc, 'span', 'velm-palette-name', row.command.label);
      const on = row.command.toggle ? checked(row.command) : null;
      if (on === true) {
        const tick = el(doc, 'span', 'velm-palette-check', '✓');
        tick.setAttribute('aria-label', 'on');
        name.append(tick);
      }
      const keys = webKeys(row.command);
      const key = el(doc, 'span', 'velm-palette-key', keys.length ? label(keys[0]) : '');
      item.append(name, key);
      if (row.available === true) {
        item.append(el(doc, 'span', 'velm-palette-trail', trail(row.command)));
      } else {
        item.setAttribute('aria-disabled', 'true');
        item.append(el(doc, 'span', 'velm-palette-why', row.available));
        item.title = row.available;
      }
      item.addEventListener('pointerdown', (event) => event.preventDefault());
      item.addEventListener('click', () => choose(index));
      item.addEventListener('pointermove', () => {
        if (row.available === true && state.highlight !== index) {
          state.highlight = index;
          mark();
        }
      });
      list.append(item);
    });
    state.highlight = rows[0].available === true ? 0 : nextEnabled(rows, -1, 1);
    mark();
  };

  field.addEventListener('input', draw);
  field.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = nextEnabled(state.rows, state.highlight, event.key === 'ArrowDown' ? 1 : -1);
      if (next >= 0) {
        state.highlight = next;
        mark();
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (state.highlight >= 0) choose(state.highlight);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
      && (event.code === 'KeyK' || String(event.key).toLowerCase() === 'k')) {
      // ⌘K again closes it, as the desktop's toggle does.
      event.preventDefault();
      close();
    }
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('velm-palette-close', close);
  // A press outside the panel — on the backdrop, which is the dialog element itself.
  dialog.addEventListener('pointerdown', (event) => {
    if (event.target === dialog) {
      const box = dialog.getBoundingClientRect();
      const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
      if (!inside) close();
    }
  });

  draw();
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  field.focus({ preventScroll: true });
  return { close, node: dialog };
}

/** The keyboard-shortcut sheet: the desktop's sections, with the keys this page binds. */
export function openShortcuts(doc, { label }) {
  ensureStyle(doc);
  const dialog = openDialog(doc, { title: 'Keyboard shortcuts', wide: true });
  const grid = el(doc, 'div', 'velm-sheet');
  for (const section of shortcutSections(label)) {
    const table = el(doc, 'table');
    if (section.prose) table.dataset.prose = '';
    const caption = el(doc, 'caption', '', section.heading);
    table.append(caption);
    const body = el(doc, 'tbody');
    for (const [what, keys] of section.rows) {
      const row = el(doc, 'tr');
      const head = el(doc, 'th', '', what);
      head.scope = 'row';
      row.append(head, el(doc, 'td', '', keys));
      body.append(row);
    }
    table.append(body);
    grid.append(table);
  }
  dialog.body.append(grid);
  dialog.actions.append(makeButton(doc, 'Close', { kind: 'primary', onClick: () => dialog.close() }));
  return dialog;
}

/** *About Velm*: the version, this build, and where the boards are kept. */
export function openAbout(doc, { version, build, server }) {
  ensureStyle(doc);
  const dialog = openDialog(doc, { title: 'About Velm' });
  dialog.body.append(el(doc, 'p', 'velm-about', aboutText({ version, build, server }).join('\n')));
  dialog.actions.append(makeButton(doc, 'Close', { kind: 'primary', onClick: () => dialog.close() }));
  return dialog;
}

/**
 * *Documentation*: the desktop's list of the project's documents, each a link. A link goes
 * through `window.open`, which inside a host is the host's (`embed.js` hands http(s) to
 * `velm:open-link`, and the host opens it in the system browser).
 */
export function openDocumentation(doc, { open }) {
  ensureStyle(doc);
  const dialog = openDialog(doc, {
    title: 'Documentation',
    detail: 'The project’s own documents, in docs/ beside the source:',
  });
  const list = el(doc, 'ul', 'velm-docs');
  for (const [file, what] of DOCUMENTS) {
    const item = el(doc, 'li');
    const link = el(doc, 'a', '', file);
    link.href = DOCS_BASE + file;
    link.rel = 'noopener noreferrer';
    link.target = '_blank';
    link.addEventListener('click', (event) => {
      event.preventDefault();
      open(link.href);
    });
    item.append(link, el(doc, 'span', '', what));
    list.append(item);
  }
  dialog.body.append(list);
  dialog.actions.append(makeButton(doc, 'Close', { kind: 'primary', onClick: () => dialog.close() }));
  return dialog;
}
