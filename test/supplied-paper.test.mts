import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noveltySuppliedPageRangeLimit } from '@coldharvest/contracts/go-v2';
import {
  documentTitle,
  pageOverLimit,
  pageRanges,
  rangesLeftOut,
  rangesNamed,
  suppliedText,
} from '../src/launch/supplied-paper.ts';

const prose = (page: number, words = 60) =>
  Array.from({ length: words }, (_, index) => 'filler' + String.fromCharCode(97 + ((page * 7 + index) % 26))).join(' ');

test('novelty --update: a paper that fits is given whole; a long one by its front matter and most relevant pages', () => {
  const whole = suppliedText(['One', '--- x (text sha256 y) ---'], 'anything', 1000);
  assert.deepEqual(whole, {
    text: '[page 1]\nOne\n\n[page 2]\n --- x (text sha256 y) ---',
    ranges: [{ from: 1, to: 2 }],
    pages: { total: 2, given: 2 },
    cut: false,
  });
  const pages = Array.from({ length: 100 }, (_, index) => prose(index + 1));
  pages[0] = 'A Thesis on Harmonic Labels\n' + pages[0];
  pages[4] = 'Abstract\n' + pages[4];
  pages[6] =
    'Contents\n' + Array.from({ length: 9 }, (_, index) => `Chapter ${index} . . . . . ${index * 9}`).join('\n');
  pages[7] = Array.from({ length: 9 }, (_, index) => `Section ${index} . . . . . ${index * 9}`).join('\n');
  pages[39] = 'Theorem. Every tree has a harmonic labelling of its vertices.\n' + pages[39];
  // The paper's own statement about the problem shares one word with the result, far from the rest.
  pages[79] = 'It was conjectured that all trees behave so.\n' + pages[79];
  const { text, ranges, pages: given, cut } = suppliedText(pages, 'Every tree admits a harmonic labelling', 9000)!;
  assert.ok(text.length <= 9000);
  assert.equal(cut, true);
  assert.equal(given.total, 100);
  const chosen = ranges.flatMap(({ from, to }) => Array.from({ length: to - from + 1 }, (_, index) => from + index));
  assert.equal(chosen.length, given.given);
  for (const page of [1, 5, 7, 8, 39, 40, 41, 79, 80, 81]) assert.ok(chosen.includes(page), `page ${page}: ${chosen}`);
  assert.deepEqual(
    [...text.matchAll(/^\[page (\d+)\]$/gmu)].map((match) => Number(match[1])),
    chosen
  );
});

test('novelty --update: --pages names the pages instead, in order; ranges stay within what the record can name', () => {
  assert.deepEqual(pageRanges('62, 40-42,41-44 , 45'), [
    { from: 40, to: 45 },
    { from: 62, to: 62 },
  ]);
  for (const typed of ['', '0-3', '5-2', '4-', 'ii-iv', '1;2', '1,,2']) assert.equal(pageRanges(typed), null, typed);
  assert.equal(
    pageRanges(Array.from({ length: noveltySuppliedPageRangeLimit }, (_, index) => index * 2 + 1).join(',')),
    null
  );
  assert.equal(rangesNamed(pageRanges('1-3,40-62,70')!), '1-3, 40-62 and 70');
  const pages = Array.from({ length: 200 }, (_, index) => prose(index + 1));
  const only = suppliedText(pages, 'fillera', 5000, pageRanges('150-152,3')!)!;
  // The title page goes with them: the checker first decides which paper the text is of.
  assert.deepEqual(only.ranges, [
    { from: 1, to: 1 },
    { from: 3, to: 3 },
    { from: 150, to: 152 },
  ]);
  assert.equal(only.cut, true);
  assert.deepEqual(suppliedText(['', 'Title', 'Two', 'Three'], 'x', 1000, pageRanges('4')!)!.ranges, [
    { from: 2, to: 2 },
    { from: 4, to: 4 },
  ]);
  // Named pages past the limit are left out from there on, each of the others whole.
  const tight = suppliedText(pages, 'x', pages[0]!.length * 3 + 90, pageRanges('10-20')!)!;
  assert.deepEqual(tight.ranges, [
    { from: 1, to: 1 },
    { from: 10, to: 11 },
  ]);
  assert.ok(tight.text.endsWith(pages[10]!));
  assert.deepEqual(rangesLeftOut(pageRanges('10-20')!, tight.ranges), [{ from: 12, to: 20 }]);
  // It never takes the room of the first page asked for.
  assert.deepEqual(suppliedText(pages, 'x', pages[9]!.length + 30, pageRanges('10')!)!.ranges, [{ from: 10, to: 10 }]);
  // Pages an earlier check had give way to those it did not, except the title page.
  const long = pages.map((page) => page + ' fillera'.repeat(40));
  const first = suppliedText(long, 'fillera', 5000)!;
  const had = new Set(
    first.ranges.flatMap(({ from, to }) => Array.from({ length: to - from + 1 }, (_, i) => from + i))
  );
  const next = suppliedText(long, 'fillera', 5000, undefined, had)!;
  assert.equal(next.ranges[0]!.from, 1);
  const given = next.ranges.flatMap(({ from, to }) => Array.from({ length: to - from + 1 }, (_, i) => from + i));
  const again = given.filter((page) => had.has(page));
  // Only room that no other page fits goes to one they had.
  assert.ok(given.length - again.length > 3 * again.length, given.join(' ') + ' after ' + [...had].join(' '));
  // A page without text is never given nor named as read, and stops nothing after it: the paper is then not whole.
  const scanned = suppliedText(['One', ' \n', '7', 'Four'], 'x', 1000)!;
  assert.deepEqual(scanned.ranges, [
    { from: 1, to: 1 },
    { from: 4, to: 4 },
  ]);
  assert.deepEqual([scanned.pages, scanned.cut], [{ total: 4, given: 2 }, true]);
  assert.doesNotMatch(scanned.text, /\[page [23]\]/u);
  assert.deepEqual(suppliedText(['One', '', 'Three'], 'x', 1000, pageRanges('2-3')!)!.ranges, [
    { from: 1, to: 1 },
    { from: 3, to: 3 },
  ]);
  assert.equal(suppliedText(['One', ''], 'x', 1000, pageRanges('2')!), null);
  assert.equal(pageOverLimit(['short', 'a'.repeat(5000), 'end'], 1000), 2);
  assert.equal(pageOverLimit(['short', 'end'], 1000), null);
  // No page is ever cut: one longer than the limit is left out, and alone it gives nothing.
  assert.equal(suppliedText(['a'.repeat(5000)], 'x', 1000), null);
  assert.equal(suppliedText(['short', 'a'.repeat(5000)], 'x', 1000, pageRanges('2')!), null);
  assert.deepEqual(suppliedText(['short', 'a'.repeat(5000), 'end'], 'x', 1000), {
    text: '[page 1]\nshort\n\n[page 3]\nend',
    ranges: [
      { from: 1, to: 1 },
      { from: 3, to: 3 },
    ],
    pages: { total: 3, given: 2 },
    cut: true,
  });
  // A page that holds its number alone is an image: not read.
  assert.deepEqual(suppliedText(['One', 'xii', '- 3 -', 'Page 4 of 9', 'Five'], 'x', 1000)!.ranges, [
    { from: 1, to: 1 },
    { from: 5, to: 5 },
  ]);
  // Short pages between blank ones: more ranges than the record can name, so the pages not read yet go first.
  const gaps = Array.from({ length: 131 }, (_, index) => (index % 2 ? '' : 'Lemma on trees ' + index));
  const some = suppliedText(gaps, 'trees', 100_000)!;
  assert.equal(some.ranges.length, noveltySuppliedPageRangeLimit);
  const others = suppliedText(gaps, 'trees', 100_000, undefined, new Set(some.ranges.map(({ from }) => from)))!;
  const left = gaps.flatMap((page, index) =>
    page && !some.ranges.some(({ from }) => from === index + 1) ? [index + 1] : []
  );
  assert.ok(left.length === 2 && left.every((page) => others.ranges.some(({ from }) => from === page)));
  // Pages scattered through a long paper never make more ranges than the record can name.
  const scattered = Array.from({ length: 900 }, (_, index) => (index % 4 ? 'plain words here' : 'harmonic labelling'));
  assert.ok(suppliedText(scattered, 'harmonic labelling', 9000)!.ranges.length <= noveltySuppliedPageRangeLimit);
});

test('novelty --update: a paper is recognized by the title its file states only when its first pages say it too', () => {
  const pages = ['ON HARMONIC\nLABELS OF TREES\n\nJ. Example', prose(2), prose(3), prose(4)];
  assert.deepEqual(documentTitle(pages, 'On Harmonic Labels  of Trees'), { title: 'On Harmonic Labels of Trees' });
  // An old file name, a template's title or none: how the text begins says it.
  for (const stated of ['Microsoft Word - draft7.doc', '', null])
    assert.deepEqual(documentTitle(['1', ...pages], stated), { begins: 'ON HARMONIC LABELS OF TREES J. Example' });
});
