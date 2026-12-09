// The library's two pieces of interface that are not cards: a menu, and a small dialog.
//
// They replace `window.prompt` and `window.confirm`, which a host application may suppress
// (Electron does not show them at all in Open Bot Code's window) and which cannot say why a name
// was refused or wait for the server's answer. Each dialog here keeps itself open while its
// action runs and shows the server's own sentence when the action fails, so a refusal is read in
// the place the person was typing rather than in a line somewhere else on the page.
//
// Rules this file keeps, because the rest of `web/` keeps them:
// - Text is only ever set with `textContent`: titles and folder names are other people's words.
// - Colours, type and shape come from `tokens.css` (`var(--velm-*)`) and nowhere else. The
//   classes are structural; VH may restyle `ACTIONS_CSS` freely.
// - A control that cannot do anything is not drawn (`disabled` items say why in `title`).

const STYLE_ID = 'velm-library-actions-style';

const ACTIONS_CSS = `
.velm-menu {
  position: fixed;
  z-index: var(--velm-layer-menu);
  min-width: 200px;
  max-width: min(320px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  box-sizing: border-box;
  padding: var(--velm-space-1);
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  box-shadow: 0 0 0 1px var(--velm-edge), var(--velm-shadow-menu);
  color: var(--velm-text);
  font: var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
}
.velm-menu-item {
  display: flex;
  align-items: center;
  gap: var(--velm-space-2);
  width: 100%;
  min-height: var(--velm-row-sm);
  box-sizing: border-box;
  padding: 0 var(--velm-space-3);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: default;
}
.velm-menu-item:hover:not(:disabled) { background: var(--velm-hover); }
/* The keyboard's row is filled a step deeper than the pointer's, as in the board's menus, so
   the two can be told apart when both are on screen. */
.velm-menu-item:focus-visible { background: var(--velm-pressed); outline: none; }
.velm-menu-item:disabled { color: var(--velm-text-dim); }
.velm-menu-item[data-danger] { color: var(--velm-danger-text); }
.velm-menu-item[data-danger]:hover:not(:disabled), .velm-menu-item[data-danger]:focus-visible { background: var(--velm-danger-soft); }
.velm-menu-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.velm-menu-check { flex: 0 0 auto; width: 16px; text-align: center; color: var(--velm-accent-text); }
.velm-menu-sep { height: 1px; margin: var(--velm-space-1) var(--velm-space-2); background: var(--velm-border); }

.velm-dialog {
  width: min(420px, calc(100vw - 32px));
  box-sizing: border-box;
  padding: 0;
  border: 0;
  border-radius: var(--velm-radius-lg);
  background: var(--velm-surface-raised);
  box-shadow: 0 0 0 1px var(--velm-edge), var(--velm-shadow-float);
  color: var(--velm-text);
  font: var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
}
.velm-dialog::backdrop { background: var(--velm-scrim); }
.velm-dialog-form { display: flex; flex-direction: column; gap: var(--velm-space-3); padding: var(--velm-space-5); margin: 0; }
.velm-dialog-title { margin: 0; font-size: var(--velm-size-title); font-weight: var(--velm-weight-semibold); letter-spacing: var(--velm-tracking-tight); overflow-wrap: anywhere; }
.velm-dialog-detail { margin: 0; color: var(--velm-text-secondary); overflow-wrap: anywhere; }
.velm-dialog-field {
  width: 100%;
  box-sizing: border-box;
  min-height: var(--velm-control);
  padding: 0 var(--velm-space-3);
  border: 0;
  border-radius: var(--velm-radius-sm);
  /* Filled and borderless, like every other field in Velm's web chrome. */
  background: var(--velm-field);
  color: var(--velm-text);
  font: inherit;
}
.velm-dialog-field::placeholder { color: var(--velm-text-dim); }
.velm-dialog-field:focus { outline: 2px solid var(--velm-focus); outline-offset: 0; }
.velm-dialog-field:disabled { color: var(--velm-text-dim); }
.velm-dialog-choices { display: flex; flex-direction: column; gap: var(--velm-space-1); max-height: 260px; overflow-y: auto; margin: 0; padding: 0; border: 0; }
.velm-dialog-choice { display: flex; align-items: center; gap: var(--velm-space-2); min-height: var(--velm-row-sm); padding: 0 var(--velm-space-2); border-radius: var(--velm-radius-sm); }
.velm-dialog-choice:hover { background: var(--velm-hover); }
.velm-dialog-choice span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.velm-dialog-error { margin: 0; color: var(--velm-danger-text); overflow-wrap: anywhere; }
.velm-dialog-error:empty { display: none; }
.velm-dialog-actions { display: flex; justify-content: flex-end; gap: var(--velm-space-2); margin-top: var(--velm-space-2); }

/* ── The library's filing controls (boards.js) ── */
/* A card and its two buttons. The buttons sit over the picture's corner, beside the link and
   never inside it; the star keeps VH's chip, the menu button shows on hover and focus (always
   on a touch screen, which has no hover). */
.velm-lib-cell { position: relative; flex: none; }
.velm-lib-card-actions { position: absolute; top: 12px; right: 12px; display: flex; gap: var(--velm-space-1); }
.velm-lib-card-actions .velm-lib-star, .velm-lib-row-actions .velm-lib-star { position: static; }
.velm-lib-star-btn { padding: 0; border: 0; font: inherit; cursor: default; }
@media (hover: hover) { .velm-lib-star-btn:hover { color: var(--velm-warning); } }
.velm-lib-star-btn:disabled { opacity: 0.6; }
.velm-lib-more {
  width: 22px; height: 22px; display: flex; align-items: center; justify-content: center;
  padding: 0; border: 0; border-radius: var(--velm-radius-sm);
  background: var(--velm-float); color: var(--velm-text-muted);
  box-shadow: 0 0 0 1px var(--velm-border), var(--velm-shadow-card);
  opacity: 0;
  transition: opacity var(--velm-duration-fast) var(--velm-ease-out);
}
.velm-lib-cell:hover .velm-lib-more, .velm-lib-cell:focus-within .velm-lib-more,
.velm-lib-more[aria-expanded="true"] { opacity: 1; }
@media (hover: none) { .velm-lib-more { opacity: 1; } }
@media (hover: hover) { .velm-lib-more:hover { color: var(--velm-text); } }
.velm-lib-more:focus-visible, .velm-lib-star-btn:focus-visible, .velm-lib-add:focus-visible {
  outline: 2px solid var(--velm-focus); outline-offset: 1px; opacity: 1;
}
/* A list row and its buttons: the hairline moves from the row to the wrapper. */
.velm-lib-rowwrap { display: flex; align-items: center; border-bottom: 1px solid var(--velm-border); }
.velm-lib-rowwrap:last-child { border-bottom: 0; }
.velm-lib-rowwrap > .velm-lib-row { flex: 1 1 auto; min-width: 0; border-bottom: 0; }
.velm-lib-row-actions { flex: none; display: flex; align-items: center; gap: var(--velm-space-1); padding: 0 var(--velm-space-2); }
.velm-lib-row-actions .velm-lib-star { width: 22px; height: 22px; background: none; box-shadow: none; }
.velm-lib-row-actions .velm-lib-more { opacity: 1; background: none; box-shadow: none; }
/* The sidebar's Folders caption with its New folder button. */
.velm-lib-caption-row { display: flex; align-items: center; justify-content: space-between; gap: var(--velm-space-2); }
.velm-lib-add {
  flex: none; width: 22px; height: 22px; display: flex; align-items: center; justify-content: center;
  padding: 0; border: 0; border-radius: var(--velm-radius-sm); background: none; color: var(--velm-text-muted);
}
@media (hover: hover) { .velm-lib-add:hover { background: var(--velm-hover); color: var(--velm-text); } }
`;

/** Put this file's stylesheet on the page. The library calls it on mount, for its card buttons. */
export function ensureActionsStyle(doc) {
  ensureStyle(doc);
}

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = ACTIONS_CSS;
  (doc.head || doc.documentElement).append(style);
}

// ── the menu ─────────────────────────────────────────────────────────────────

/** The menu on screen, if any. One at a time: opening a second closes the first. */
let current = null;

/** Close whatever menu is open. `restoreFocus` returns focus to what opened it. */
export function closeMenu(restoreFocus = false) {
  if (!current) return;
  const { node, cleanup, opener } = current;
  current = null;
  cleanup();
  node.remove();
  if (restoreFocus && opener && typeof opener.focus === 'function') {
    try {
      opener.focus({ preventScroll: true });
    } catch {
      /* gone from the document */
    }
  }
}

/**
 * Where a menu of `size` goes: under the anchor (or at the point), kept inside the viewport.
 * Pure, for the tests.
 */
export function placeMenu({ anchor, point, size, viewport, gap = 4, margin = 8 }) {
  let left;
  let top;
  if (point) {
    left = point.x;
    top = point.y;
  } else if (anchor) {
    left = anchor.right - size.width;
    if (left < margin) left = anchor.left;
    top = anchor.bottom + gap;
    if (top + size.height > viewport.height - margin && anchor.top - gap - size.height >= margin) {
      top = anchor.top - gap - size.height;
    }
  } else {
    left = (viewport.width - size.width) / 2;
    top = (viewport.height - size.height) / 2;
  }
  left = Math.min(Math.max(margin, left), Math.max(margin, viewport.width - margin - size.width));
  top = Math.min(Math.max(margin, top), Math.max(margin, viewport.height - margin - size.height));
  return { left: Math.round(left), top: Math.round(top) };
}

/**
 * Open a menu.
 *
 * `items`: `{ label, run, danger, disabled, title, checked }` or `{ separator: true }`. `anchor`
 * is the button that opened it (the menu goes under it and focus returns to it), `point` a
 * `{x, y}` for a right-click. Answers the menu element.
 */
export function openMenu({ doc = document, anchor = null, point = null, items, label = 'Actions' }) {
  closeMenu(false);
  ensureStyle(doc);
  const win = doc.defaultView || window;
  const node = doc.createElement('div');
  node.className = 'velm-menu';
  node.setAttribute('role', 'menu');
  node.setAttribute('aria-label', label);
  node.tabIndex = -1;

  const buttons = [];
  for (const item of items) {
    if (!item) continue;
    if (item.separator) {
      if (node.lastChild && !node.lastChild.classList.contains('velm-menu-sep')) {
        const sep = doc.createElement('div');
        sep.className = 'velm-menu-sep';
        sep.setAttribute('role', 'separator');
        node.append(sep);
      }
      continue;
    }
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'velm-menu-item';
    button.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
    if (item.checked !== undefined) button.setAttribute('aria-checked', item.checked ? 'true' : 'false');
    button.tabIndex = -1;
    if (item.danger) button.dataset.danger = '';
    if (item.disabled) button.disabled = true;
    if (item.title) button.title = item.title;
    const check = doc.createElement('span');
    check.className = 'velm-menu-check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = item.checked ? '✓' : '';
    const text = doc.createElement('span');
    text.className = 'velm-menu-label';
    text.textContent = item.label;
    button.append(check, text);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (button.disabled) return;
      closeMenu(true);
      try {
        const done = item.run && item.run();
        if (done && typeof done.catch === 'function') done.catch((error) => win.console && win.console.error(error));
      } catch (error) {
        if (win.console) win.console.error(error);
      }
    });
    node.append(button);
    buttons.push(button);
  }
  while (node.lastChild && node.lastChild.classList.contains('velm-menu-sep')) node.lastChild.remove();

  node.style.left = '0px';
  node.style.top = '0px';
  node.style.visibility = 'hidden';
  doc.body.append(node);
  const rect = node.getBoundingClientRect();
  const place = placeMenu({
    anchor: anchor ? anchor.getBoundingClientRect() : null,
    point,
    size: { width: rect.width, height: rect.height },
    viewport: { width: win.innerWidth, height: win.innerHeight },
  });
  node.style.left = `${place.left}px`;
  node.style.top = `${place.top}px`;
  node.style.visibility = '';

  const enabled = () => buttons.filter((button) => !button.disabled);
  const focusAt = (index) => {
    const list = enabled();
    if (list.length === 0) return;
    const at = ((index % list.length) + list.length) % list.length;
    list[at].focus({ preventScroll: true });
  };
  const onKey = (event) => {
    const list = enabled();
    const at = list.indexOf(doc.activeElement);
    if (event.key === 'ArrowDown') focusAt(at + 1);
    else if (event.key === 'ArrowUp') focusAt(at < 0 ? -1 : at - 1);
    else if (event.key === 'Home') focusAt(0);
    else if (event.key === 'End') focusAt(-1);
    else if (event.key === 'Escape') closeMenu(true);
    else if (event.key === 'Tab') closeMenu(false);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const onOutside = (event) => {
    if (!node.contains(event.target)) closeMenu(false);
  };
  const onAway = () => closeMenu(false);
  const onScroll = (event) => {
    if (!node.contains(event.target)) closeMenu(false);
  };
  node.addEventListener('keydown', onKey);
  doc.addEventListener('pointerdown', onOutside, true);
  win.addEventListener('blur', onAway);
  win.addEventListener('resize', onAway);
  doc.addEventListener('scroll', onScroll, true);
  current = {
    node,
    opener: anchor || doc.activeElement,
    cleanup() {
      node.removeEventListener('keydown', onKey);
      doc.removeEventListener('pointerdown', onOutside, true);
      win.removeEventListener('blur', onAway);
      win.removeEventListener('resize', onAway);
      doc.removeEventListener('scroll', onScroll, true);
    },
  };
  if (anchor) anchor.setAttribute('aria-expanded', 'true');
  const opener = anchor;
  const close = current.cleanup;
  current.cleanup = () => {
    close();
    if (opener) opener.setAttribute('aria-expanded', 'false');
  };
  if (enabled().length > 0) focusAt(0);
  else node.focus({ preventScroll: true });
  return node;
}

// ── the dialog ───────────────────────────────────────────────────────────────

/**
 * A modal dialog with an optional text field or list of choices, kept open while `submit` runs.
 *
 * `submit(value)` answers `null` (or nothing) on success — the dialog closes and the promise
 * resolves with the value — or a sentence, which is shown and keeps the dialog open. It may be
 * async; while it runs, the buttons are disabled so a double click cannot send twice. Escape
 * and Cancel resolve `null`.
 *
 * ⚠ The `<form>` is never submitted: its `submit` event is always prevented. That is what lets
 * Enter in the field confirm, while the page's policy can say `form-action 'none'`.
 */
function dialog({
  doc = document,
  title,
  detail = '',
  field = null,
  choices = null,
  confirm = 'OK',
  cancel = 'Cancel',
  danger = false,
  submit = null,
}) {
  ensureStyle(doc);
  const opener = doc.activeElement;
  const node = doc.createElement('dialog');
  node.className = 'velm-dialog';
  const form = doc.createElement('form');
  form.className = 'velm-dialog-form';
  form.noValidate = true;
  const heading = doc.createElement('h2');
  heading.className = 'velm-dialog-title';
  heading.textContent = title;
  heading.id = `velm-dialog-title-${Math.random().toString(36).slice(2)}`;
  node.setAttribute('aria-labelledby', heading.id);
  form.append(heading);
  if (detail) {
    const text = doc.createElement('p');
    text.className = 'velm-dialog-detail';
    text.textContent = detail;
    form.append(text);
  }

  let input = null;
  if (field) {
    input = doc.createElement('input');
    input.type = 'text';
    input.className = 'velm-dialog-field';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = field.value ?? '';
    if (field.placeholder) input.placeholder = field.placeholder;
    if (field.maxLength) input.maxLength = field.maxLength;
    input.setAttribute('aria-label', field.label || title);
    form.append(input);
  }

  let readChoice = null;
  if (choices) {
    const group = doc.createElement('fieldset');
    group.className = 'velm-dialog-choices';
    const legend = doc.createElement('legend');
    legend.className = 'visually-hidden';
    legend.textContent = choices.label || title;
    group.append(legend);
    const name = `velm-choice-${Math.random().toString(36).slice(2)}`;
    const radios = [];
    for (const option of choices.options) {
      const row = doc.createElement('label');
      row.className = 'velm-dialog-choice';
      const radio = doc.createElement('input');
      radio.type = 'radio';
      radio.name = name;
      radio.checked = Boolean(option.selected);
      radio.dataset.index = String(radios.length);
      const text = doc.createElement('span');
      text.textContent = option.label;
      row.append(radio, text);
      group.append(row);
      radios.push({ radio, option });
    }
    let newName = null;
    if (choices.create) {
      const row = doc.createElement('label');
      row.className = 'velm-dialog-choice';
      const radio = doc.createElement('input');
      radio.type = 'radio';
      radio.name = name;
      const text = doc.createElement('span');
      text.textContent = choices.create.label;
      row.append(radio, text);
      group.append(row);
      newName = doc.createElement('input');
      newName.type = 'text';
      newName.className = 'velm-dialog-field';
      newName.placeholder = choices.create.placeholder || '';
      newName.autocomplete = 'off';
      newName.spellcheck = false;
      newName.setAttribute('aria-label', choices.create.label);
      newName.addEventListener('input', () => {
        radio.checked = true;
      });
      radio.addEventListener('change', () => {
        if (radio.checked) newName.focus();
      });
      radios.push({ radio, option: { create: true } });
      form.append(group, newName);
    } else {
      form.append(group);
    }
    readChoice = () => {
      const picked = radios.find(({ radio }) => radio.checked);
      if (!picked) return null;
      if (picked.option.create) return { create: newName ? newName.value : '' };
      return { value: picked.option.value };
    };
  }

  const error = doc.createElement('p');
  error.className = 'velm-dialog-error';
  error.setAttribute('role', 'alert');
  form.append(error);

  const actions = doc.createElement('div');
  actions.className = 'velm-dialog-actions';
  const no = doc.createElement('button');
  no.type = 'button';
  no.className = 'btn';
  no.textContent = cancel;
  const yes = doc.createElement('button');
  yes.type = 'submit';
  yes.className = danger ? 'btn btn-danger' : 'btn btn-accent';
  yes.textContent = confirm;
  actions.append(no, yes);
  form.append(actions);
  node.append(form);
  doc.body.append(node);

  return new Promise((resolve) => {
    let busy = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        if (node.open) node.close();
      } catch {
        /* closed already */
      }
      node.remove();
      if (opener && typeof opener.focus === 'function' && opener.isConnected) {
        try {
          opener.focus({ preventScroll: true });
        } catch {
          /* nothing to return to */
        }
      }
      resolve(value);
    };
    const value = () => (readChoice ? readChoice() : input ? input.value : true);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      const answer = value();
      if (readChoice && answer === null) {
        error.textContent = 'Choose one.';
        return;
      }
      if (!submit) {
        finish(answer);
        return;
      }
      busy = true;
      yes.disabled = true;
      no.disabled = true;
      if (input) input.disabled = true;
      error.textContent = '';
      let refusal = null;
      try {
        refusal = await submit(answer);
      } catch (thrown) {
        refusal = thrown && thrown.message ? thrown.message : String(thrown);
      }
      busy = false;
      yes.disabled = false;
      no.disabled = false;
      if (input) input.disabled = false;
      if (refusal) {
        error.textContent = String(refusal);
        if (input) {
          input.focus();
          input.select();
        }
        return;
      }
      finish(answer);
    });
    no.addEventListener('click', () => {
      if (!busy) finish(null);
    });
    node.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (!busy) finish(null);
    });
    if (typeof node.showModal === 'function') node.showModal();
    else node.setAttribute('open', '');
    if (input) {
      input.focus();
      input.select();
    } else {
      yes.focus();
    }
  });
}

/** Ask for one line of text. Resolves the text, or `null` when cancelled. */
export function askText({ doc, title, detail, label, value = '', placeholder, maxLength, confirm = 'Save', submit }) {
  return dialog({ doc, title, detail, field: { label, value, placeholder, maxLength }, confirm, submit });
}

/** Ask a yes-or-no question. Resolves `true`, or `null` when cancelled. */
export function confirmAction({ doc, title, detail, confirm = 'OK', danger = false, submit }) {
  return dialog({ doc, title, detail, confirm, danger, submit });
}

/**
 * Choose one of `options` (`{label, value, selected}`), or name a new one when `create` is
 * given. Resolves `{value}` or `{create: name}`, or `null` when cancelled.
 */
export function chooseOne({ doc, title, detail, label, options, create = null, confirm = 'Move', submit }) {
  return dialog({ doc, title, detail, choices: { label, options, create }, confirm, submit });
}
