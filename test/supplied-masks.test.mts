import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fullNames, ownNames } from '../src/launch/own-name.ts';
import { maskedText, masksOf, withoutRepeated } from '../src/launch/supplied-masks.ts';

const mine = masksOf(['Jo Example']);
/** The text as a provider is given it, with nothing hidden by `--hide` unless named. */
const masked = (text: string, ...hidden: string[]) => maskedText(text, masksOf(['Jo Example'], hidden)).text;
const untouched = (text: string, masks = mine) =>
  assert.deepEqual(maskedText(text, masks), { text, masked: 0, found: [] });
const objects = ['graph', 'matroid', 'lattice', 'surface', 'polytope', 'cycle'];
const body = (page: number) => `Lemma ${page + 1}. Every small ${objects[page]} is planar.`;
/** Six pages of a paper, each with this line below its text (or above it). */
const six = (line: string | ((page: number) => string), above = false) =>
  objects.map((_, page) => {
    const printed = typeof line === 'string' ? line : line(page);
    return above ? printed + '\n' + body(page) : body(page) + '\n' + printed;
  });

test('novelty --update: a stamp loses its email address and the person’s own name, whatever its words', () => {
  for (const [stamp, given] of [
    ['Licensed to Jo Example <jo@example.edu>', 'Licensed to [removed] <[removed]>'],
    ['Prepared for Jo Example <jo@example.edu>', 'Prepared for [removed] <[removed]>'],
    ['Downloaded by Jo Example <jo@example.edu> on 24 Dec 2026', 'Downloaded by [removed] <[removed]> on 24 Dec 2026'],
    ['Licensee=Example Institute/5924, User=Example, Jo', 'Licensee=Example Institute/5924, User=[removed]'],
    ['PURCHASED BY JO EXAMPLE', 'PURCHASED BY [removed]'],
    ['Sold to Jo Example, order 1234', 'Sold to [removed], order 1234'],
    ['Requested by: Jo Example', 'Requested by: [removed]'],
    ['downloaded by jo.example', 'downloaded by jo.example'],
  ] as const)
    assert.equal(masked(stamp), given);
  // A line break inside the name or the address, and the break stays.
  assert.equal(masked('Downloaded by Jo\nExample on 24 December'), 'Downloaded by [removed]\n on 24 December');
  assert.equal(masked('Prepared for Jo Exam-\nple'), 'Prepared for [removed]\n');
  assert.equal(masked('write to jo.exam-\nple@cs.exam-\nple.edu now'), 'write to [removed]\n now');
  assert.equal(masked('write to jo@example.\nedu now'), 'write to [removed]\n now');
  // However its letters are set.
  assert.equal(
    maskedText('Copy of JOSE\u0301 STE\ufb03 here', masksOf(['José Steffi'])).text,
    'Copy of [removed] here'
  );
  // An address in every form a paper prints it.
  for (const address of [
    '{jo,ann}@example.edu',
    'jo+x@mail.example.co.uk',
    "o'example@example.org",
    'jose\u0301@example.edu',
  ])
    assert.equal(masked(`(${address}).`), '([removed]).', address);
  assert.equal(masked('mailto:jo@example.edu'), 'mailto:[removed]');
  // Several addresses with one host, over two lines, and a hyphen as it is typeset.
  assert.equal(masked('{jo.example, ann.sample,\nbo.third}@cs.example.edu'), '[removed]\n');
  for (const address of ['jo.example@uni\u2010example.de', 'jo\u2010x@example.de', 'jo\u2011x@uni\u2011example.de'])
    assert.equal(masked(`at ${address}, here`), 'at [removed], here', address);
  assert.equal(masked('jo.example\n@example.edu'), '[removed]\n');
  assert.equal(masked('jo.example@example.\nEDU'), '[removed]\n');
  // With spaces around its `@`, an address looks as a product of matrices does: it stays, and the command says that
  // `ch` removes the addresses it recognizes.
  untouched('jo @ example.edu, and X @ w.reshape in code');
  untouched('exact foo\n@Nat.succ_le_iff bar');
  // Broken before its `@`, one goes with a full stop after it too; what may be code stays, with the line above.
  for (const [text, left] of [
    ['E-mail: jo.example\n@example.edu.', 'E-mail: [removed]\n.'],
    ['{jo.example, ann.sample}\n@example.edu. We', '[removed]\n. We'],
    ['(jo.example\n@cs.example.ac.uk)', '([removed]\n)'],
    ['jo.example\n@uni-example.de, and', '[removed]\n, and'],
  ] as const)
    assert.equal(masked(text), left);
  for (const code of [
    'rw foo\n@eq.refl nat',
    'exact bar\n@h.symm.trans',
    'exact bar\n@iff.mp _ _',
    'refine foo\n@h.le',
    'lemma foo {n : ℕ | n is even and\nn is larger than every x in S}\n@finset.sum S',
    'return f(x)\n@jax.jit',
    'return x\n@app.route',
    'return x\n@pytest.fixture',
    'return x\n@site.com.handler',
    'return x\n@site.org_name',
  ])
    untouched(code);
  // Part of a longer word is another word.
  untouched('Banjo Example and Jo Examples');
  // The number of places is what the person is told.
  assert.equal(maskedText('Jo Example (jo@example.edu) and Example, Jo', mine).masked, 3);
});

test('novelty --hide: a cover sheet, a library or another person is masked by name, and nothing else is', () => {
  const sheet = 'PATRON: Sample, Ann\nPATRON ID: asample7\nPATRON EMAIL: ann@example.edu\nDelivered to: Ann Sample';
  // The address goes by itself. Another person's name stays until it is hidden: the command says so.
  assert.equal(masked(sheet), sheet.replace('ann@example.edu', '[removed]'));
  assert.equal(
    masked(sheet, 'Sample, Ann', 'Ann Sample', 'asample7'),
    'PATRON: [removed]\nPATRON ID: [removed]\nPATRON EMAIL: [removed]\nDelivered to: [removed]'
  );
  // The person's own name on such a sheet needs no option.
  assert.equal(masked('PATRON: Example, Jo\nShip To:\nJo Example'), 'PATRON: [removed]\nShip To:\n[removed]');
  assert.equal(masked('at EXAMPLE\nUniversity\u2019s library', 'Example University'), 'at [removed]\n’s library');
  assert.equal(
    masked('see https://example.org/a/very/lo\nng/link', 'https://example.org/a/very/long/link'),
    'see [removed]\n'
  );
  assert.equal(masked('作者张伟证明', '张伟'), '作者[removed]证明');
  // A short word breaks over a line where its script allows it anywhere, or at a hyphen of its own.
  assert.equal(masked('作者张\n伟证明', '张伟'), '作者[removed]\n证明');
  assert.equal(masked('order AB-\n12 of', 'AB-12'), 'order [removed]\n of');
  assert.equal(maskedText('for Li-\nNa Example', masksOf(['Li-Na Example'])).text, 'for [removed]\n');
  // Whole words alone: a short name takes no part of another word, nor a letter with its index below it.
  assert.equal(
    masked('By Li, the linear part of L\ni is Lipschitz.', 'li'),
    'By [removed], the linear part of L\ni is Lipschitz.'
  );
  // Text that reads as a pattern is only text.
  assert.equal(masked('Copy (a+b)* [1] of x', '(a+b)* [1]'), 'Copy [removed] of x');
  const some = masksOf([], ['Ann Sample', 'Nobody Here']);
  assert.deepEqual(maskedText('for Ann Sample', some), { text: 'for [removed]', masked: 1, found: ['Ann Sample'] });
});

test('novelty --update: no statement, title or definition is lost for its words', () => {
  for (const line of [
    'This string is printed by the machine after finitely many steps.',
    'This word is printed on the output tape, so L is recursively enumerable.',
    'This number is printed by Algorithm 2 on input n.',
    'Ordered: any two elements are comparable.',
    '1. User: pick a random nonce and send it to the server.',
    'Copy: move the head to the right until a blank is read.',
    'Ordered Sets for Data Analysis',
    'Access Structures for Secret Sharing',
    'Ordered Groups from Topology',
    '3.2 Access Structures from Graphs',
    'Ordered by Inclusion',
    'Copy of the Klein Bottle',
    'printed by Alice and Bob.',
    'Downloaded from the LMFDB, the curve y^2 = x^3 + 1 has rank 0.',
    'where A@B is the tensor product, and @Nat.succ_le_iff is used',
    'X @ W.T has rank k',
  ])
    untouched('Text\n' + line + '\nmore text');
  // Statements on most pages of a file, each its own: a number in them is no page number.
  const listing = six((page) => `Graph ${page + 3} has chromatic number 2 and girth 4`);
  assert.deepEqual(withoutRepeated(listing), { pages: listing, deleted: 0 });
  // Nor is one that a page holds in its middle, or that does not count up with the pages.
  const middle = objects.map((_, page) =>
    ['One', 'Two', 'Three', `The chromatic number of graph ${page + 3}`, 'Four', 'Five', 'Six'].join('\n')
  );
  assert.deepEqual(withoutRepeated(middle).pages, middle);
  const values = six((page) => `The largest girth found is ${[4, 9, 5, 12, 6, 7][page]}`);
  assert.deepEqual(withoutRepeated(values).pages, values);
  // A formula's own short line may stand on every page.
  for (const line of ['otherwise,', 'if and only if', 'k = 1', '(1)'])
    assert.equal(withoutRepeated(six(line)).deleted, 0, line);
});

test('novelty --update: a line on most pages goes, with its page number or without', () => {
  const title = 'Planar Graphs and Other Small Things';
  const titled = (pages: string[]) => [title + '\n' + pages[0]!, ...pages.slice(1)];
  const pages = titled(objects.map((_, page) => body(page)));
  for (const line of [
    'Downloaded by Example University on 24 December 2026',
    (page: number) => `Journal of Examples ${page + 101}`,
    (page: number) => `${page + 1} A. AUTHOR AND B. AUTHOR`,
    (page: number) => `Example Press · Page ${page + 1} of 6`,
  ])
    for (const above of [true, false])
      assert.deepEqual(withoutRepeated(titled(six(line, above)), [title]), { pages, deleted: 6 }, String(line));
  // On half of the pages, or on two of three, it stays.
  const half = pages.map((page, index) => (index % 2 ? page + '\nDownloaded by Example University' : page));
  assert.deepEqual(withoutRepeated(half, [title]).pages, half);
  const short = [pages[0]!, ...pages.slice(1, 3).map((page) => page + '\nDownloaded by Example University')];
  assert.deepEqual(withoutRepeated(short, [title]).pages, short);
});

test('novelty --update: the paper’s title stays on one page at least, whichever title the checks know', () => {
  const named = 'Ordered Sets for Data Analysis: A Survey';
  const headed = (line: string) => [
    line + '\nA. Author\nThe graceful tree conjecture is open.',
    ...objects.slice(1).map((_, page) => line + '\n' + body(page)),
  ];
  // As the running head of every page it is the title still, known as it is, longer, or set otherwise.
  for (const known of [
    named,
    named.toUpperCase(),
    named + ' of the Field',
    'Ordered sets for data analysis — a survey',
  ])
    assert.deepEqual(withoutRepeated(headed(named), [null, known]), { pages: headed(named), deleted: 0 }, known);
  // Nothing the first pages print is the title known: none, a file's old name, one with a formula, or another paper's
  // that they mention. The first page with the line keeps it.
  for (const unknown of [
    [],
    [null],
    ['Microsoft Word - draft7.doc'],
    ['On $K_n$-free graphs'],
    ['Graceful tree conjecture'],
  ])
    for (const pages of [headed(named), ['', 'A cover page of its own', ...headed(named)]]) {
      const { pages: left, deleted } = withoutRepeated(pages, unknown);
      assert.deepEqual([left.filter((page) => page.includes(named)).length, deleted], [1, 5], String(unknown));
      assert.equal(left[pages.length - 6], pages[pages.length - 6]);
    }
  // Known shorter than it is printed, one page keeps it.
  assert.deepEqual(withoutRepeated(headed(named), ['Ordered Sets for Data Analysis']), {
    pages: headed(named).map((page, at) => (at ? page.slice(named.length + 1) : page)),
    deleted: 5,
  });
  // A stamp that names the paper is no title: it goes from every page where the title stands by itself, and one page
  // keeps it where nothing else tells the title.
  for (const stamp of [
    `Licensed to Ann Sample: ${named}`,
    `Example, Jo. ${named}, Example Press, 2010. Example Ebooks, http://example.org/lib/example-ebooks/detail?docID=123.`,
    `${named} Downloaded from example.org by EXAMPLE UNIVERSITY`,
  ]) {
    const stamped = objects.map((_, page) => (page ? '' : named + '\n') + body(page) + '\n' + stamp);
    const { pages: left, deleted } = withoutRepeated(stamped, [named]);
    assert.deepEqual([left, deleted], [stamped.map((page) => page.slice(0, -stamp.length - 1)), 6], stamp);
    const alone = stamped.map((page) => page.replace(named + '\n', ''));
    assert.deepEqual(
      withoutRepeated(alone, [named]).pages.map((page) => page.includes(named)),
      objects.map((_, page) => !page)
    );
  }
  // Printed over two lines as a title, it tells the running head from the title.
  const over = [
    'Ordered Sets for\nData Analysis:\nA Survey\nA. Author',
    ...headed('J. Synthetic Mathematics').slice(1),
  ];
  assert.equal(withoutRepeated(over, [named]).deleted, 5);
  // A title as long as a page, or a page of empty lines, takes no longer.
  const started = performance.now();
  const lines = Array.from({ length: 3 }, () => 'a\n'.repeat(100_000) + '\n'.repeat(300_000));
  withoutRepeated(lines, ['a '.repeat(190), 'a '.repeat(100_000)]);
  assert.ok(performance.now() - started < 20_000);
});

test('novelty --update: an IP address goes beside an email address, a time or the word IP; a part’s number never does', () => {
  for (const [line, given] of [
    ['IP Address: 84.12.3.4', 'IP Address: [removed]'],
    ['130.126.162.100 on Thu, 24 Dec 2026 12:00:00 UTC', '[removed] on Thu, 24 Dec 2026 12:00:00 UTC'],
    ['from 2001:db8:abcd::12 at 12:00', 'from [removed] at 12:00'],
    ['(192.0.2.7) jo@example.edu', '([removed]) [removed]'],
    ['IP 192.0.2.7:8080.', 'IP [removed]:8080.'],
  ] as const)
    assert.equal(masked(line), given);
  for (const line of [
    'By Lemma 3.2.1.4, the claim holds at 12:30.',
    'By Theorem 3.2.1.4 the IP is feasible.',
    'Sections 3.2.1.4 and 3.2.1.5 treat IP.',
    '3.2.1.4 IP and PSPACE',
    '3.2.1.4 Every tree is planar.',
    'There are 123.234.111.222 such graphs.',
    'We append x :: xs at 12:30.',
  ])
    untouched(line);
});

test('novelty --update: a paper by someone with the person’s name loses that name alone', () => {
  const paper = [
    'On Harmonic Labels of Trees\nJo Example and A. Author\nAbstract. We prove that every tree has a harmonic label.',
    'Theorem 2 (Example, 2019). Every tree with n leaves has a label.\nProof. See J. Example [3].',
    'References\n[3] Example, Jo. Labels of graphs. J. Synth. Math. 4 (2019), 1-9.',
  ];
  const given = paper.map((page) => maskedText(page, mine).text);
  assert.deepEqual(given, [
    paper[0]!.replace('Jo Example', '[removed]'),
    paper[1],
    paper[2]!.replace('Example, Jo', '[removed]'),
  ]);
  assert.deepEqual(withoutRepeated(given).pages, given);
});

test('novelty --update: only a full name of two words or more is the person’s', () => {
  assert.deepEqual(fullNames(['jo', '', 'Example', 'jo 42', 'root', ' Jo   Example '], 'jo'), ['Jo Example']);
  assert.deepEqual(fullNames(['jo example'], 'Jo Example'), []);
  assert.ok(fullNames(['Example, Jo'], 'jo').includes('Jo Example'));
  assert.ok(fullNames(['Jo Example, PhD'], 'jo').includes('Jo Example'));
  // What stands beside a name on an account is on no stamp: the person is told that theirs may stay.
  for (const name of ['Jo Example', 'J. Example', 'Jo Q. Example', "Jo O'Example-Sample", 'José Example', '山田 太郎'])
    assert.deepEqual(masksOf([name]).names, [name]);
  for (const name of ['Jo Example (ACME)', 'Dr. Jo Example', 'Jo Example <jo@example.edu>', 'Example, Jo, PhD'])
    assert.deepEqual(masksOf(fullNames([name], 'jo')).names, [], name);
  assert.deepEqual(masksOf([]).names, []);
  // One that cannot be used does not hide the same name as git has it.
  assert.deepEqual(masksOf(['Dr. Jo Example', 'Dr Jo Example']).names, ['Dr Jo Example']);
  assert.deepEqual(masksOf(['Jo Example (ACME)', 'Dr Jo Example', 'dr jo example', 'Jo Example']).names, [
    'Dr Jo Example',
    'Jo Example',
  ]);
});

test('novelty --update: git’s name is found, and an account with no entry, no git or no folder finds none', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'own-name-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = path.join(root, 'gitconfig');
  await fs.writeFile(config, '[user]\n\tname = Jo Synthetic Example\n');
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  assert.ok((await ownNames(env, root)).includes('Jo Synthetic Example'));
  assert.ok((await ownNames(env, null)).includes('Jo Synthetic Example'));
  for (const [without, cwd] of [
    [{ PATH: root }, root],
    [{ ...env, GIT_CONFIG_GLOBAL: path.join(root, 'none') }, root],
    [env, path.join(root, 'gone')],
  ] as const)
    assert.ok(!(await ownNames(without, cwd)).includes('Jo Synthetic Example'));
  // `userInfo` throws for a user the system does not list.
  const absent = t.mock.method(os, 'userInfo', () => {
    throw new Error('ENOENT: no such file or directory, uv_os_get_passwd');
  });
  // The module under test imports `userInfo` by name.
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await ownNames(env, root), ['Jo Synthetic Example']);
    assert.deepEqual(await ownNames({ PATH: root }, root), []);
    assert.equal(absent.mock.callCount(), 2);
  } finally {
    absent.mock.restore();
    syncBuiltinESMExports();
  }
});

test('novelty --update: no text can make the search for a name go round for ever', async () => {
  const module = new URL('../src/launch/supplied-masks.ts', import.meta.url).href;
  // In a process of its own, with a time limit: a loop that never ends would hold this one too.
  const script = `
    import { maskedText, masksOf } from ${JSON.stringify(module)};
    const said = [];
    for (const [name, text] of [['𠮷野', 'by 𠮷野 here'], ['𠮷野 太郎', '𠮷野\\n太郎'], ['😀 Reader Club', 'for 😀 Reader Club'], ['😀😀', '😀😀😀😀'], ['𝒜𝒜', '𝒜𝒜𝒜 x𝒜𝒜']])
      said.push(maskedText(text, masksOf([name], [name])).text);
    // Rare characters, halves of them, marks and breaks in every order.
    const pieces = ['😀', '𠮷', '\\ud83d', '\\ude00', 'e\\u0301', 'ﬁ', '-\\n', '\\n', ' ', 'a', '1', ',', '𝒜', '한', '伟'];
    let seed = 7;
    const next = (below) => (seed = (seed * 48271) % 2147483647) % below;
    const some = (length) => Array.from({ length }, () => pieces[next(pieces.length)]).join('');
    for (let turn = 0; turn < 4000; turn++) {
      const text = some(40);
      maskedText(text, masksOf([], [text.slice(next(20), 20 + next(20)), some(3)].filter((hidden) => hidden.trim())));
    }
    console.log(JSON.stringify(said));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--max-old-space-size=400', '--input-type=module', '--eval', script],
    { timeout: 60_000 }
  );
  assert.deepEqual(JSON.parse(stdout), [
    'by [removed] here',
    '[removed]\n',
    'for [removed]',
    '[removed]',
    '𝒜𝒜𝒜 x[removed]',
  ]);
});

test('novelty --update: text made to be slow to search is searched in the time ordinary text takes', () => {
  const masks = masksOf(['Jo Example'], ['aaaaaaaab', 'Example University']);
  const length = 400_000;
  const started = performance.now();
  for (const piece of ['a', 'a.', 'a@', 'a@b.', 'a-\n', '{a', 'jo ', 'jo\n', '1.', '1.2.3.4 ', 'a:', 'é', '\n', ' '])
    maskedText('IP 12:30 Lemma jo' + piece.repeat(length / piece.length), masks);
  // Together they take about a second; the pattern this replaced took minutes for the first alone.
  assert.ok(performance.now() - started < 30_000);
});
