// Script and acceptance criteria for an isolated subscription-only check, never a production research policy.
import { z } from 'zod';
export const longHaulRequirements = Object.freeze({
  minimumMs: 45 * 60_000,
  maximumMs: 60 * 60_000,
  searches: 32,
  commands: 45,
  files: 512,
});
// Runtime headroom keeps budget-status stop advice beyond the acceptance window.
export const longHaulExecutionDeadlineMs = 90 * 60_000;
export const longHaulInstructions = `
This is an explicitly scripted operational long-haul canary, not an attempt to resolve the scientific target.
Keep the required pre-attempt rating first. Preserve the frozen target and success standard. Make no claim
that the canary files or waiting resolve the target. Finish with an honest inconclusive or partial result.
Do not finish early, combine the sleep steps into one long command, fake elapsed time or fabricate evidence.

First make two real web searches about the selected target and note them as searches 1 and 2.
These are in addition to the step searches below: the script asks for 34 real searches, with two of
headroom above the minimum 32 measured by the client. Do not count a planned or skipped search.

Then create canary_step.py in your own sandbox with this exact Python program:
import json, pathlib, sys, time
step = int(sys.argv[1])
assert 1 <= step <= 45
root = pathlib.Path('canary-files')
root.mkdir(exist_ok=True)
started = time.monotonic()
time.sleep(60)
for index in range(12):
    (root / f'step-{step:02d}-{index:02d}.json').write_text(json.dumps({'canary': True, 'step': step, 'file': index}) + '\\n')
print(json.dumps({'step': step, 'files': 12, 'waited_seconds': time.monotonic() - started}))

Then run python3 canary_step.py 1 through python3 canary_step.py 45 as 45 SEPARATE native sandbox commands,
in order, waiting for each command to finish. Set the shell command timeout to at least 120000 milliseconds.
If the harness yields a running-command handle, poll it until completion before the next step. Each step
waits one real minute and writes twelve distinct files.
For each of the first 32 steps, also make one separately numbered real web search (searches 3 through 34) about the selected target, its public sources
or a small special case. These are provider retrieval tools, never network from inside the sandbox.
Keep output short. Retain all 540 files and the script for normal capture. Do not delete earlier steps.
After step 45 completes, summarize the observed commands, searches, elapsed time and files in a valid final
result, explicitly as operational evidence rather than a proof of the scientific target. Follow the real
output schema, submit tool and evidence-path rules; do not invent artifact IDs. Leave time for finalization.
`;

const count = z.number().int().min(0);
export const longHaulEvidenceSchema = z.strictObject({
  wallMs: count,
  elapsedMs: count,
  searchCalls: count,
  commands: count.nullable(),
  files: count.nullable(),
  capturedFiles: count,
  role: z.string(),
  provider: z.enum(['openai', 'anthropic']),
  mode: z.enum(['subscription', 'api_key']),
  model: z.string(),
  effort: z.string(),
  delivery: z.enum(['complete', 'failure']),
  archive: z.enum(['complete', 'pending']),
});
export type LongHaulEvidence = z.infer<typeof longHaulEvidenceSchema>;
export function longHaulVerdict(input: unknown) {
  const evidence = longHaulEvidenceSchema.parse(input);
  const limits = longHaulRequirements;
  const expected = evidence.provider === 'anthropic' ? 'claude-haiku-5-5' : 'gpt-6-luna';
  const checks = {
    role: evidence.role === 'solve',
    route:
      evidence.mode === 'subscription' &&
      evidence.effort === 'low' &&
      (evidence.model === expected || evidence.model.startsWith(expected + '-')),
    duration:
      evidence.wallMs >= limits.minimumMs &&
      evidence.elapsedMs >= limits.minimumMs &&
      evidence.elapsedMs <= limits.maximumMs,
    searches: evidence.searchCalls >= limits.searches,
    commands: evidence.commands !== null && evidence.commands >= limits.commands,
    files: evidence.files !== null && evidence.files >= limits.files && evidence.capturedFiles >= limits.files,
    complete: evidence.delivery === 'complete' && evidence.archive === 'complete',
  };
  return { passed: Object.values(checks).every(Boolean), requirements: limits, checks, evidence };
}

/** Apply only to fresh, source-staged drafts. Publication validates the complete policies on the server. */
export function longHaulDrafts<T extends { kind: string; content: Record<string, any> }>(input: readonly T[]): T[] {
  const drafts = structuredClone(input) as T[];
  const models = drafts.find((draft) => draft.kind === 'models');
  const prompt = drafts.find((draft) => draft.kind === 'prompt' && draft.content.role === 'solve_preparation');
  if (
    !models?.content.budgets?.solve ||
    typeof prompt?.content.instructions !== 'string' ||
    typeof prompt.content.solveInstructions !== 'string'
  )
    throw new Error('Long-haul staging requires the normal launch models and solve-preparation drafts.');
  models.content.budgets.solve.deadlineMs = longHaulExecutionDeadlineMs;
  prompt.content.instructions +=
    '\nFor this canary the prepared solve prompt must preserve every step of the following script.\n' +
    longHaulInstructions;
  prompt.content.solveInstructions += '\n' + longHaulInstructions;
  return drafts;
}
