// K2 (CH-144): catalog source text reads on the terminal as the website (server 75642d7) shows it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { displaySourceText, isOeisRecord } from '../src/launch/source-text.ts';

test('OEIS internal-format lines read as labelled lines, with plain author names', () => {
  const context = [
    '%N A386863 a(n) = Sum_{k=0..n} 2^(n-k) * binomial(3*n+1,k).',
    '%F A386863 a(n) = [x^n] (1+x)^(3*n+1)/(1-2*x)^(2*n).',
    '%F A386863 Conjecture D-finite with recurrence a(n)=0. - _R. J. Mathar_, Nov 02 2026',
    '%Q A386863 an unknown line type stays as it is',
  ].join('\r\n');
  assert.equal(
    displaySourceText(context),
    [
      'Name: a(n) = Sum_{k=0..n} 2^(n-k) * binomial(3*n+1,k).',
      'Formula: a(n) = [x^n] (1+x)^(3*n+1)/(1-2*x)^(2*n).',
      'Formula: Conjecture D-finite with recurrence a(n)=0. - R. J. Mathar, Nov 02 2026',
      '%Q A386863 an unknown line type stays as it is',
    ].join('\n')
  );
  // Subscripts in formulas are not author marks.
  assert.equal(displaySourceText('a_n_ and Sum_{k} and x_Y_z'), 'a_n_ and Sum_{k} and x_Y_z');
  assert.ok(isOeisRecord(context));
  assert.ok(!isOeisRecord('The sequence A386863 is 100% open.\n%N is a label'));
  // Prose that quotes a record line is prose.
  assert.ok(!isOeisRecord('It counts lattice paths. A formula:\n%F A386863 a(n) = 1.'));
  assert.ok(isOeisRecord('%N A386863 a(n) = 1.\n\n%F A386863 a(n) = 2.\n'));
});

test('TeX thin spaces and CRLF line ends are plain; program lines keep their code', () => {
  assert.equal(
    displaySourceText('(W.\\,Magnus). The problem of the isomorphism to\r\nthe trivial group, $n > 2$.'),
    '(W. Magnus). The problem of the isomorphism to\nthe trivial group, $n > 2$.'
  );
  assert.equal(
    displaySourceText('%o A123456 (Python) def f(_Data_): return _Data_ \\, 1\n%p A123456 _Seq_ := proc(n) end:'),
    'Program: (Python) def f(_Data_): return _Data_ \\, 1\nMaple: _Seq_ := proc(n) end:'
  );
});

test('Markdown code keeps its literals: spans and fenced blocks are not prose', () => {
  assert.equal(
    displaySourceText('Does `f(_Data_)` halt, asks _R. J. Mathar_.'),
    'Does `f(_Data_)` halt, asks R. J. Mathar.'
  );
  assert.equal(displaySourceText('```\ng(_Seq_) \\, 1\n```\n_A. B_ said'), '```\ng(_Seq_) \\, 1\n```\nA. B said');
});
