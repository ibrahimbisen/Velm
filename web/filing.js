// The library's filing — stars, folders, Recently deleted — as pure data and pure operations.
//
// The server holds one filing (`library.json`) and answers it on `GET /api/v1/library` as rows:
// each board says whether it is starred, which folder it is in and when it was deleted, and the
// folders come as a list. A change is written back whole on `POST /api/v1/library`
// (`{"spaces","starred","trashed"}`), so every change is **read, modify, write**: rebuild the
// filing from the rows just read, apply one operation, send it with `If-Match: <revision>`. A 409
// means somebody else wrote in between — the desktop app syncing, another window — and the
// caller reads again and re-applies the same operation to what is there now.
//
// Every operation here is the desktop app's own (`crates/vellum-app/src/library.rs`), rule for
// rule, so a board filed in a tab and one filed on the Mac end up the same:
//
//   trash      records the board and the time; the board **keeps its folder and its star**, so
//              restoring puts it back exactly as it was. Deleting twice keeps the first time.
//   restore    takes it out of Recently deleted, nothing else.
//   star       one list; starring twice is one star.
//   move       a board is in at most one folder; `null` takes it out of every folder.
//   folders    a name is trimmed, must not be empty and must not be taken (exact match, as the
//              desktop compares); after a create, rename or pin the folders are sorted pinned
//              first, then by lower-cased name. Deleting a folder never touches its boards.
//
// Nothing here touches the network or the DOM, so `web/tests/filing.test.mjs` runs it in Node.

/** The longest folder name accepted. The desktop has no limit; a filing is capped at 256 KB. */
export const MAX_SPACE_NAME = 200;

/** A refusal a person can read: shown as is, never a stack trace. */
export class FilingRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'FilingRefusal';
  }
}

/**
 * The filing, rebuilt from a normalised library (`normalizeLibrary` in `boards.js`).
 *
 * `{ spaces: [{name, boards: [id], pinned}], starred: [id], trashed: [{id, at}] }` — ids, never
 * paths; `at` in **seconds**, as the desktop writes it (the rows carry milliseconds).
 *
 * What the rows cannot say is lost, and that is the server's own pruning: a filed board that is
 * not on this server any more is dropped from every list, exactly as `GET` already hides it.
 */
export function filingFromLibrary(library) {
  const boards = library && Array.isArray(library.boards) ? library.boards : [];
  const rows = library && Array.isArray(library.spaces) ? library.spaces : [];
  const spaces = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row.name !== 'string') continue;
    const name = row.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    spaces.push({ name, boards: [], pinned: row.pinned === true });
  }
  const starred = [];
  const trashed = [];
  for (const board of boards) {
    if (!board || typeof board.id !== 'string' || !board.id) continue;
    if (board.starred) starred.push(board.id);
    if (board.trashed) trashed.push({ id: board.id, at: Math.max(0, Math.round(Number(board.trashed) / 1000)) });
    if (typeof board.space === 'string' && board.space) {
      const space = spaces.find((candidate) => candidate.name === board.space.trim());
      if (space) space.boards.push(board.id);
    }
  }
  return { spaces, starred, trashed };
}

/** The board's path in a filing: its id is its file stem. */
export function boardPath(id) {
  return `${id}.vellum`;
}

/** The body `POST /api/v1/library` takes — the desktop's own `filing_body` shape. */
export function filingBody(filing) {
  return {
    spaces: filing.spaces.map((space) => ({
      name: space.name,
      boards: space.boards.map(boardPath),
      pinned: Boolean(space.pinned),
    })),
    starred: filing.starred.map(boardPath),
    trashed: filing.trashed.map((entry) => ({ path: boardPath(entry.id), at: entry.at })),
  };
}

/** Whether two filings would write the same file — a no-op is not sent. */
export function sameFiling(a, b) {
  return JSON.stringify(filingBody(a)) === JSON.stringify(filingBody(b));
}

function copy(filing) {
  return {
    spaces: filing.spaces.map((space) => ({ name: space.name, boards: space.boards.slice(), pinned: Boolean(space.pinned) })),
    starred: filing.starred.slice(),
    trashed: filing.trashed.map((entry) => ({ id: entry.id, at: entry.at })),
  };
}

/**
 * Compare by code point, like Rust's `str::cmp` — `<` on JS strings compares UTF-16 code
 * units, which orders a character above U+FFFF before U+E000–U+FFFF and the desktop does not.
 */
function compareCodePoints(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const difference = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

/** The desktop's `sort_spaces`: pinned first, then by lower-cased name. Stable. */
export function sortSpaces(spaces) {
  return spaces.slice().sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return compareCodePoints(a.name.toLowerCase(), b.name.toLowerCase());
  });
}

/** A folder name as it will be stored, or a refusal saying why it cannot be. */
export function cleanSpaceName(raw, existing, { except = null } = {}) {
  const name = String(raw ?? '').trim();
  if (!name) throw new FilingRefusal('A folder needs a name.');
  if (Array.from(name).length > MAX_SPACE_NAME) throw new FilingRefusal('That name is too long for a folder.');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new FilingRefusal('A folder name cannot hold control characters.');
  if (existing.some((space) => space.name === name && space.name !== except)) {
    throw new FilingRefusal(`There is already a folder called “${name}”.`);
  }
  return name;
}

/** Star or unstar one board. */
export function setStarred(filing, id, starred) {
  const next = copy(filing);
  next.starred = next.starred.filter((candidate) => candidate !== id);
  if (starred) next.starred.push(id);
  return next;
}

/** File a board under a folder, or under none with `null`. A board is in at most one. */
export function moveToSpace(filing, id, name) {
  const next = copy(filing);
  for (const space of next.spaces) space.boards = space.boards.filter((candidate) => candidate !== id);
  if (name != null) {
    const space = next.spaces.find((candidate) => candidate.name === name);
    if (!space) throw new FilingRefusal(`The folder “${name}” is not there any more.`);
    space.boards.push(id);
  }
  return next;
}

/** A new, empty folder. */
export function createSpace(filing, raw) {
  const next = copy(filing);
  const name = cleanSpaceName(raw, next.spaces);
  next.spaces.push({ name, boards: [], pinned: false });
  next.spaces = sortSpaces(next.spaces);
  return next;
}

/** A new folder with one board already in it — "Move to folder → New folder…". */
export function createSpaceWith(filing, raw, id) {
  const made = createSpace(filing, raw);
  return moveToSpace(made, id, String(raw).trim());
}

/** Rename a folder. Its boards follow it; renaming to its own name changes nothing. */
export function renameSpace(filing, from, raw) {
  const next = copy(filing);
  const space = next.spaces.find((candidate) => candidate.name === from);
  if (!space) throw new FilingRefusal(`The folder “${from}” is not there any more.`);
  const name = cleanSpaceName(raw, next.spaces, { except: from });
  if (name === from) return next;
  space.name = name;
  next.spaces = sortSpaces(next.spaces);
  return next;
}

/** Delete a folder. **Never its boards**: they stay, filed under no folder. */
export function deleteSpace(filing, name) {
  const next = copy(filing);
  next.spaces = next.spaces.filter((space) => space.name !== name);
  return next;
}

/** Pin a folder to the top of the list (and to the Recent page), or unpin it. */
export function setSpacePinned(filing, name, pinned) {
  const next = copy(filing);
  const space = next.spaces.find((candidate) => candidate.name === name);
  if (!space) throw new FilingRefusal(`The folder “${name}” is not there any more.`);
  space.pinned = Boolean(pinned);
  next.spaces = sortSpaces(next.spaces);
  return next;
}

/** Move a board to Recently deleted. It keeps its folder and its star. */
export function trash(filing, id, nowSeconds) {
  if (filing.trashed.some((entry) => entry.id === id)) return copy(filing);
  const next = copy(filing);
  next.trashed.push({ id, at: Math.max(0, Math.floor(Number(nowSeconds) || 0)) });
  return next;
}

/** Take a board back out of Recently deleted, exactly as it was. */
export function restore(filing, id) {
  const next = copy(filing);
  next.trashed = next.trashed.filter((entry) => entry.id !== id);
  return next;
}

/**
 * What "Delete permanently" and "Empty Recently deleted" do, in the words the dialog uses.
 *
 * Exact, because a person deciding is owed the truth: velmd's RULE ZERO forbids removing or
 * moving a board file (`crates/velmd/tests/rule_zero.rs`), so the server records the board as
 * gone and every list and every open path refuses it from then on — but the file stays on disk
 * until somebody removes it by hand. Inside Open Bot Code that disk is this computer's, in Open
 * Bot Code's own Velm folder; on a standalone server it is the server's data folder.
 */
export function purgeExplanation({ hosted = false, count = 1 } = {}) {
  const them = count === 1 ? 'It leaves' : 'They leave';
  const where = hosted
    ? 'this computer, in Open Bot Code’s Velm data folder'
    : 'the server, in its data folder';
  const files = count === 1 ? 'The file itself stays' : 'The files themselves stay';
  return (
    `${them} every list and can never be opened in Velm again. This cannot be undone in Velm. ` +
    `${files} on ${where}, because Velm never deletes a board file.`
  );
}
