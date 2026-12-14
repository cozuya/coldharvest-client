// The solve's pre-attempt rating checkpoint: finding it in assistant text, fixing its position against the
// first research tool call, and bringing it together with the answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPreAttempt, reconcilePreAttempt } from '../src/launch/checkpoint.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
import { launchRequest } from '../src/launch/engine.ts';
import { launchInstructions, launchProfile, launchTask } from './helpers/launch-native.mts';

const rating = { stars: 3, rationale: 'Synthetic rationale with a brace } and a "quote".' };
const checkpoint = JSON.stringify({ kind: 'pre_attempt', rating });

test('a checkpoint is found alone, in prose and in a code fence, and nothing else is taken for one', () => {
  assert.deepEqual(findPreAttempt(checkpoint)?.rating, rating);
  assert.deepEqual(
    findPreAttempt(`My rating first.\n\n\`\`\`json\n${checkpoint}\n\`\`\`\nNow the work.`)?.rating,
    rating
  );
  // Quotes and braces in the prose around it do not hide it.
  assert.deepEqual(findPreAttempt(`It is "hard} to say. ${checkpoint} That's {all.`)?.rating, rating);
  // An earlier object that is not a checkpoint does not hide it; the first valid one is the one found.
  const second = JSON.stringify({ kind: 'pre_attempt', rating: { stars: 5, rationale: 'Later.' } });
  assert.deepEqual(findPreAttempt(`{"note":"pre_attempt follows"} ${checkpoint} ${second}`)?.rating, rating);
  // Nothing is coerced: a wrong kind, stars out of range, an extra field, a rating as text.
  for (const text of [
    'I rate this pre_attempt at three stars.',
    JSON.stringify({ kind: 'post_attempt', rating }),
    JSON.stringify({ kind: 'pre_attempt', rating: { ...rating, stars: 6 } }),
    JSON.stringify({ kind: 'pre_attempt', rating, extra: true }),
    JSON.stringify({ pre_attempt: rating, extra: true }),
    JSON.stringify({ checkpoint: 'pre_attempt', rating: { ...rating, stars: '3' } }),
    JSON.stringify({ kind: 'pre_attempt', rating: JSON.stringify(rating) }),
    `{"kind":"pre_attempt","rating":{"stars":3,"rationale":"never closed"`,
    '',
  ])
    assert.equal(findPreAttempt(text), null, text);
  // Text past the scan bound is not searched.
  assert.equal(findPreAttempt(`${'x'.repeat(256 * 1024)}${checkpoint}`), null);
});

test('the rating is kept only when stated first and repeated exactly; otherwise it is omitted with the reason', () => {
  const answer = { outcome: 'partial', preAttempt: rating, preAttemptUnavailable: null };
  const kept = reconcilePreAttempt(answer, { rating, first: true });
  assert.deepEqual(kept, { output: answer, reason: null, checkpoint: { kind: 'pre_attempt', rating } });
  const omitted = (reason: string) => ({
    output: { outcome: 'partial', preAttempt: null, preAttemptUnavailable: reason },
    reason,
    checkpoint: null,
  });
  assert.deepEqual(reconcilePreAttempt(answer, null), omitted('missing'));
  assert.deepEqual(reconcilePreAttempt(answer, { rating, first: false }), omitted('late'));
  assert.deepEqual(
    reconcilePreAttempt(answer, { rating: { ...rating, stars: 4 }, first: true }),
    omitted('contradictory')
  );
  // A reason the model gave stands, whatever the stream showed; an answer with neither is stated as missing.
  assert.deepEqual(
    reconcilePreAttempt(
      { ...answer, preAttempt: null, preAttemptUnavailable: 'late' as const },
      { rating, first: true }
    ),
    omitted('late')
  );
  assert.deepEqual(reconcilePreAttempt({ ...answer, preAttempt: null }, { rating, first: true }), omitted('missing'));
  // A rating beside a reason is contradictory metadata from the model; the observed checkpoint decides.
  assert.deepEqual(
    reconcilePreAttempt({ ...answer, preAttemptUnavailable: 'late' as const }, { rating, first: true }).output,
    answer
  );
});

const budgetFor = async (role: 'solve' | 'novelty') => {
  const profile = launchProfile(role, 'openai'),
    task = launchTask(profile);
  const request = await launchRequest(task, launchInstructions(profile), '00000000-0000-4000-8000-000000000001', {
    selectedFieldKeys: ['synthetic-field'],
    suppliedFindingIds: [],
  });
  return new ProfileBudget(request.task.profile, Date.now(), [], request.task.launch);
};

test('a checkpoint was stated first only in the first assistant message and before any tool call', async () => {
  const first = await budgetFor('solve');
  assert.equal(first.preAttempt, null);
  // Blocks of one message share its id (Claude Code sends them as separate frames); blank text is no output.
  first.assistantText('  \n', 'msg-0');
  first.assistantText('My rating before any work.', 'msg-1');
  first.assistantText(checkpoint, 'msg-1');
  first.startCommand('cmd-1', 'command');
  first.assistantText(
    JSON.stringify({ kind: 'pre_attempt', rating: { stars: 1, rationale: 'A later one.' } }),
    'msg-2'
  );
  assert.deepEqual(first.preAttempt, { rating, first: true });

  // After any tool call, the answer call and `submit` included: work, or the answer itself, came before it.
  for (const begin of [
    (budget: ProfileBudget) => budget.startCommand('cmd-1', 'command'),
    (budget: ProfileBudget) => budget.start('search-1', 'search'),
    (budget: ProfileBudget) => budget.start('web-1', null),
    (budget: ProfileBudget) => budget.start('exec-1', 'internal'),
  ]) {
    const late = await budgetFor('solve');
    begin(late);
    late.assistantText(checkpoint, 'msg-1');
    assert.deepEqual(late.preAttempt, { rating, first: false });
  }
  // In a later message with no tool call in between: an argument may already have been made in the first.
  const second = await budgetFor('solve');
  second.assistantText('Here is the whole argument, with no tools.', 'msg-1');
  second.assistantText(checkpoint, 'msg-2');
  assert.deepEqual(second.preAttempt, { rating, first: false });

  // Only a solve is watched: any other role's receipt states nothing about a checkpoint.
  const screen = await budgetFor('novelty');
  screen.assistantText(checkpoint, 'msg-1');
  assert.equal(screen.preAttempt, undefined);
});

test('a repair session is not watched: what it states is not a rating from before the work', async () => {
  const profile = launchProfile('solve', 'openai'),
    task = launchTask(profile);
  const request = await launchRequest(task, launchInstructions(profile), '00000000-0000-4000-8000-000000000001', {
    selectedFieldKeys: ['synthetic-field'],
    suppliedFindingIds: [],
  });
  const repair = new ProfileBudget(request.task.profile, Date.now(), [], { ...request.task.launch, repair: 2 });
  repair.assistantText(checkpoint, 'msg-1');
  assert.equal(repair.preAttempt, undefined);
});
