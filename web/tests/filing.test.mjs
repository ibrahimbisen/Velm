// `web/filing.js` under `node --test`: the library's filing operations, rule for rule against
// the desktop's `crates/vellum-app/src/library.rs`.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FilingRefusal,
  MAX_SPACE_NAME,
  boardPath,
  cleanSpaceName,
  createSpace,
  createSpaceWith,
  deleteSpace,
  filingBody,
  filingFromLibrary,
  moveToSpace,
  purgeExplanation,
  renameSpace,
  restore,
  sameFiling,
  setSpacePinned,
  setStarred,
  sortSpaces,
  trash,
} from '../filing.js';
import { normalizeLibrary } from '../boards.js';

/** A library as `GET /api/v1/library` answers it, through the page's own normaliser. */
function sampleLibrary() {
  return normalizeLibrary({
    revision: 'r1',
    boards: [
      { id: 'plan', title: 'Plan', items: 3, modified: 1700000000000, starred: true, space: 'Work', trashed: null, thumbnail: null },
      { id: 'cars', title: 'Cars', items: 9, modified: 1690000000000, starred: false, space: null, trashed: null, thumbnail: null },
      { id: 'old', title: 'Old', items: 1, modified: 1680000000000, starred: true, space: 'Work', trashed: 1700000100, thumbnail: null },
    ],
    spaces: [
      { name: 'Work', pinned: true, boards: 1 },
      { name: 'Books', pinned: false, boards: 0 },
    ],
  });
}

test('the library keeps its revision, and the filing is rebuilt from its rows', () => {
  const library = sampleLibrary();
  assert.equal(library.revision, 'r1');
  assert.equal(library.boards.find((board) => board.id === 'old').trashed, 1700000100 * 1000, 'rows carry milliseconds');
  const filing = filingFromLibrary(library);
  assert.deepEqual(filing, {
    spaces: [
      { name: 'Work', boards: ['plan', 'old'], pinned: true },
      { name: 'Books', boards: [], pinned: false },
    ],
    starred: ['plan', 'old'],
    trashed: [{ id: 'old', at: 1700000100 }],
  });
});

test('the body is the desktop filing shape, with stems as file names and seconds', () => {
  const body = filingBody(filingFromLibrary(sampleLibrary()));
  assert.deepEqual(body, {
    spaces: [
      { name: 'Work', boards: ['plan.vellum', 'old.vellum'], pinned: true },
      { name: 'Books', boards: [], pinned: false },
    ],
    starred: ['plan.vellum', 'old.vellum'],
    trashed: [{ path: 'old.vellum', at: 1700000100 }],
  });
  assert.equal(boardPath('my.board'), 'my.board.vellum', 'a stem with a dot keeps it');
});

test('a legacy library and junk rows give an empty filing rather than throwing', () => {
  assert.deepEqual(filingFromLibrary(normalizeLibrary([{ id: 'a', title: 'A' }])), { spaces: [], starred: [], trashed: [] });
  assert.deepEqual(filingFromLibrary(null), { spaces: [], starred: [], trashed: [] });
});

test('star: one list, starring twice is one star, operations never mutate their input', () => {
  const before = filingFromLibrary(sampleLibrary());
  const frozen = JSON.stringify(before);
  const starred = setStarred(before, 'cars', true);
  assert.deepEqual(starred.starred, ['plan', 'old', 'cars']);
  assert.deepEqual(setStarred(starred, 'cars', true).starred, ['plan', 'old', 'cars']);
  assert.deepEqual(setStarred(starred, 'plan', false).starred, ['old', 'cars']);
  assert.equal(JSON.stringify(before), frozen);
});

test('trash keeps the folder and the star, and the first time; restore puts it back as it was', () => {
  const before = filingFromLibrary(sampleLibrary());
  const trashed = trash(before, 'plan', 1800000000);
  assert.deepEqual(trashed.trashed, [{ id: 'old', at: 1700000100 }, { id: 'plan', at: 1800000000 }]);
  assert.deepEqual(trashed.starred, before.starred, 'still starred');
  assert.deepEqual(trashed.spaces, before.spaces, 'still filed');
  assert.deepEqual(trash(trashed, 'plan', 1900000000).trashed.at(-1), { id: 'plan', at: 1800000000 }, 'deleting twice keeps the first time');
  const restored = restore(trashed, 'plan');
  assert.ok(sameFiling(restored, before));
});

test('a board is in at most one folder; null takes it out of every folder', () => {
  const before = filingFromLibrary(sampleLibrary());
  const moved = moveToSpace(before, 'plan', 'Books');
  assert.deepEqual(moved.spaces.map((space) => space.boards), [['old'], ['plan']]);
  const unfiled = moveToSpace(moved, 'plan', null);
  assert.deepEqual(unfiled.spaces.map((space) => space.boards), [['old'], []]);
  assert.throws(() => moveToSpace(before, 'plan', 'Gone'), FilingRefusal);
});

test('folders: trimmed, not empty, not taken (exact), sorted pinned first then by name', () => {
  const before = filingFromLibrary(sampleLibrary());
  const made = createSpace(before, '  archive ');
  assert.deepEqual(made.spaces.map((space) => space.name), ['Work', 'archive', 'Books']);
  assert.throws(() => createSpace(before, '   '), /needs a name/);
  assert.throws(() => createSpace(before, 'Work'), /already a folder/);
  // The desktop compares names exactly, so a different case is a different folder.
  assert.deepEqual(createSpace(before, 'work').spaces.map((space) => space.name), ['Work', 'Books', 'work']);
  assert.throws(() => createSpace(before, 'x'.repeat(MAX_SPACE_NAME + 1)), /too long/);
  assert.throws(() => createSpace(before, 'a\nb'), /control characters/);

  const withBoard = createSpaceWith(before, ' Cars ', 'cars');
  assert.deepEqual(withBoard.spaces.find((space) => space.name === 'Cars').boards, ['cars']);
});

test('rename a folder: its boards follow, its own name is no change, a taken name is refused', () => {
  const before = filingFromLibrary(sampleLibrary());
  const renamed = renameSpace(before, 'Work', 'Office');
  assert.deepEqual(renamed.spaces, [
    { name: 'Office', boards: ['plan', 'old'], pinned: true },
    { name: 'Books', boards: [], pinned: false },
  ]);
  assert.ok(sameFiling(renameSpace(before, 'Work', ' Work '), before));
  assert.throws(() => renameSpace(before, 'Work', 'Books'), /already a folder/);
  assert.throws(() => renameSpace(before, 'Nope', 'X'), /not there any more/);
});

test('deleting a folder never touches its boards; pinning re-sorts', () => {
  const before = filingFromLibrary(sampleLibrary());
  const gone = deleteSpace(before, 'Work');
  assert.deepEqual(gone.spaces.map((space) => space.name), ['Books']);
  assert.deepEqual(gone.starred, before.starred);
  assert.deepEqual(gone.trashed, before.trashed);
  const pinned = setSpacePinned(before, 'Books', true);
  assert.deepEqual(pinned.spaces.map((space) => [space.name, space.pinned]), [['Books', true], ['Work', true]]);
});

test('folder order is by code point of the lower-cased name, as Rust compares strings', () => {
  const spaces = [
    { name: 'b', pinned: false },
    { name: 'A', pinned: false },
    { name: '\u{1F600} smile', pinned: false },
    { name: 'Ａ wide', pinned: false },
    { name: 'z', pinned: true },
  ];
  // U+FF21 < U+1F600 by code point; UTF-16 `<` would put the surrogate pair (0xD83D) first.
  assert.deepEqual(sortSpaces(spaces).map((space) => space.name), ['z', 'A', 'b', 'Ａ wide', '\u{1F600} smile']);
});

test('cleanSpaceName may keep a folder its own name when renaming', () => {
  const spaces = [{ name: 'Work' }];
  assert.equal(cleanSpaceName(' Work ', spaces, { except: 'Work' }), 'Work');
  assert.throws(() => cleanSpaceName('Work', spaces), FilingRefusal);
});

test('the purge sentence tells the truth about the file, in a host and standalone', () => {
  const hosted = purgeExplanation({ hosted: true });
  assert.match(hosted, /can never be opened in Velm again/);
  assert.match(hosted, /cannot be undone/);
  assert.match(hosted, /Open Bot Code’s Velm data folder/);
  assert.match(purgeExplanation({ hosted: false, count: 3 }), /^They leave every list/);
  assert.match(purgeExplanation({ hosted: false }), /on the server/);
});
