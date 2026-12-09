// The pure parts of `web/inspect.js`'s structured-widget and link sections: what the panel
// reads out of `velm_widget_describe`, and what it sends back to `velm_widget_edit`. The
// edits themselves are tested against a real board in `crates/vellum-web/tests/structured.rs`.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  capitalised,
  cardPlace,
  chartTypeOptions,
  counted,
  isOpenable,
  mayDescribe,
  nodeOptionLabel,
  readWidgetReply,
  stamped,
  wholeIn,
} from '../inspect.js';

test('a describe is read, a busy viewer keeps the last reading, and junk is nothing', () => {
  assert.deepEqual(readWidgetReply('busy'), { busy: true });
  assert.deepEqual(readWidgetReply('null'), { key: 'null', model: null });
  assert.deepEqual(readWidgetReply(''), { key: 'null', model: null });
  assert.deepEqual(readWidgetReply(undefined), { key: 'null', model: null });
  assert.deepEqual(readWidgetReply('{not json'), { key: 'null', model: null });
  assert.deepEqual(readWidgetReply('{"rows":3}'), { key: 'null', model: null }, 'no kind, no section');
  const text = '{"kind":"table","rows":3,"cols":2,"scene":7}';
  const reading = readWidgetReply(text);
  assert.equal(reading.key, text, 'the string is the rebuild key');
  assert.equal(reading.model.kind, 'table');
});

test('only a selection that could be a widget or a link card is described', () => {
  assert.equal(mayDescribe({ count: 1, kinds: ['table'] }), true);
  assert.equal(mayDescribe({ count: 3, kinds: ['link_preview', 'embed'] }), true);
  assert.equal(mayDescribe({ count: 2, kinds: ['table', 'sticky'] }), false);
  assert.equal(mayDescribe({ count: 1, kinds: ['sticky'] }), false);
  assert.equal(mayDescribe({ count: 0, kinds: [] }), false);
  assert.equal(mayDescribe(null), false);
});

test('every edit carries the item it was aimed at, and only a real id', () => {
  assert.deepEqual(stamped(7, { op: 'insert_row', at: 2 }), { op: 'insert_row', at: 2, scene: 7 });
  assert.deepEqual(stamped(undefined, { op: 'insert_row', at: 2 }), { op: 'insert_row', at: 2 });
  assert.deepEqual(stamped(Number.NaN, { op: 'remove_row', at: 0 }), { op: 'remove_row', at: 0 });
  const edit = { op: 'gridlines', on: true };
  stamped(3, edit);
  assert.deepEqual(edit, { op: 'gridlines', on: true }, 'the section\'s own object is not changed');
});

test('a typed count is a whole number inside its range, even when the range is empty', () => {
  assert.equal(wholeIn(1.6, 0, 3), 2);
  assert.equal(wholeIn(-4, 0, 3), 0);
  assert.equal(wholeIn(40, 0, 3), 3);
  assert.equal(wholeIn('2', 0, 3), 2);
  assert.equal(wholeIn(Number.NaN, 0, 3), 0);
  assert.equal(wholeIn(5, 0, -1), 0, 'a high below the low answers the low');
});

test('the words around the numbers', () => {
  assert.equal(counted(1, 'row', 'rows'), '1 row');
  assert.equal(counted(0, 'card', 'cards'), '0 cards');
  assert.equal(counted(3, 'card', 'cards'), '3 cards');
  assert.equal(capitalised('a table keeps at least one row'), 'A table keeps at least one row');
  assert.equal(capitalised(''), '');
  assert.equal(capitalised(undefined), '');
});

test('a card is found in whichever column holds it', () => {
  const columns = [
    { id: 1, title: 'To do', cards: [{ id: 4, label: 'a' }, { id: 5, label: 'b' }] },
    { id: 2, title: 'Done', cards: [{ id: 9, label: 'c' }] },
  ];
  const place = cardPlace(columns, 5);
  assert.equal(place.column.id, 1);
  assert.equal(place.columnIndex, 0);
  assert.equal(place.index, 1);
  assert.equal(place.card.label, 'b');
  assert.equal(cardPlace(columns, 9).columnIndex, 1);
  assert.equal(cardPlace(columns, 77), null, 'a card a collaborator deleted is nowhere');
  assert.equal(cardPlace(undefined, 4), null);
});

test('an idea in the picker is indented by its depth and never blank', () => {
  assert.equal(nodeOptionLabel({ depth: 0, text: 'Plan' }), 'Plan');
  assert.equal(nodeOptionLabel({ depth: 2, text: 'Step' }), ' '.repeat(6) + 'Step');
  assert.equal(nodeOptionLabel({ depth: 0, text: '  ' }), '(central idea)');
  assert.equal(nodeOptionLabel({ depth: 1, text: '' }), ' '.repeat(3) + '(empty idea)');
  assert.equal(nodeOptionLabel({ depth: 1, text: 'Hidden', collapsed: true, children: 2 }),
    ' '.repeat(3) + 'Hidden ▸', 'a folded branch says so');
  assert.equal(nodeOptionLabel({ depth: 1, text: 'Leaf', collapsed: true, children: 0 }),
    ' '.repeat(3) + 'Leaf');
});

test('a chart can only become a type its data can show', () => {
  const categories = chartTypeOptions('categories');
  const points = chartTypeOptions('points');
  assert.equal(categories.length, 11, 'every form `chart_tag` names');
  assert.deepEqual(categories.filter((o) => o.disabled).map((o) => o.value), ['scatter']);
  assert.deepEqual(points.filter((o) => !o.disabled).map((o) => o.value), ['scatter']);
  for (const option of [...categories, ...points]) {
    assert.equal(Boolean(option.title), option.disabled, 'a greyed type says why, a live one does not');
  }
});

test('only a web page can be opened from a card', () => {
  assert.equal(isOpenable('https://example.com/a'), true);
  assert.equal(isOpenable('  HTTP://example.com'), true);
  assert.equal(isOpenable('javascript:alert(1)'), false);
  assert.equal(isOpenable('mailto:someone@example.com'), false);
  assert.equal(isOpenable(undefined), false);
});
