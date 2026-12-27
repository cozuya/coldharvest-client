import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { NoveltyCheck } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { PrivateStoreError } from '../persistence/private-store.ts';
import { EXIT } from '../exit-codes.ts';
import { acquirePathLock, PathLockBusy } from '../persistence/path-lock.ts';
import type { SetupPrompts } from '../workflow/setup.ts';
import type { LaunchAccounts } from './accounts.ts';
import type { LaunchCommand } from './commands.ts';
import { resultMet } from './go-output.ts';
import { checkNoveltyHeadline, type NoveltyIndexEntry } from './novelty-index.ts';

export const checkDefaultsSchema = z.strictObject({ novelty: z.boolean().optional(), verify: z.boolean().optional() });
export type CheckDefaults = z.infer<typeof checkDefaultsSchema>;
export const runChecksSchema = z.strictObject({
  novelty: z.boolean(),
  verify: z.boolean(),
  forceVerify: z.boolean(),
  providers: z.array(z.enum(['openai', 'anthropic'])).optional(),
});
export type RunChecks = z.infer<typeof runChecksSchema>;

export function checkFlags(choices?: CheckDefaults, saved?: CheckDefaults) {
  return (['novelty', 'verify'] as const)
    .map((kind) => {
      const on = choices?.[kind];
      if (on === undefined || (saved && on === (saved[kind] ?? false))) return '';
      return ' --' + (on ? '' : 'no-') + kind;
    })
    .join('');
}

export function resumedCheckFlags(checks: RunChecks, saved: CheckDefaults) {
  return checkFlags(checks, checks.forceVerify ? { ...saved, verify: false } : saved);
}

export async function checkChoices(
  accounts: LaunchAccounts,
  ask: SetupPrompts['afterSolve'],
  overrides: CheckDefaults = {},
  setup = false
) {
  const saved = await accounts.checkDefaults();
  const answers: CheckDefaults = {};
  for (const kind of ['novelty', 'verify'] as const) {
    if (!ask || overrides[kind] !== undefined || (!setup && saved[kind] !== undefined)) continue;
    answers[kind] = await ask(
      kind === 'novelty'
        ? 'After a run solves the problem as stated, run a novelty check automatically?'
        : 'After a run solves the problem as stated, run a Lean check automatically?',
      kind === 'novelty'
        ? 'Usually a few minutes, with light usage.'
        : 'Can take an hour or more, with high memory use and much more usage.',
      saved[kind] ?? kind === 'novelty'
    );
  }
  if (Object.keys(answers).length)
    await accounts.saveCheckDefaults(answers).catch((error) => {
      // A run can still use this invocation's answers if its optional settings cannot be saved.
      if (setup || !(error instanceof PrivateStoreError)) throw error;
    });
  return {
    novelty: overrides.novelty ?? answers.novelty ?? saved.novelty ?? false,
    verify: overrides.verify ?? answers.verify ?? saved.verify ?? false,
    forceVerify: overrides.verify === true,
  };
}

export function supportedEndCard(refutes: boolean | null, results: readonly Parameters<typeof resultMet>[0][]) {
  return refutes !== null && results.some(resultMet);
}

export interface SolvedRun {
  checks: RunChecks;
  attemptId: string;
  resultId: string;
  accountId: string;
  target: string;
  found: boolean;
  manual?: 'novelty' | 'verify';
}

export function solvedRun(entry: NoveltyIndexEntry, choices: RunChecks, accountId: string): SolvedRun | null {
  const resultId = entry.eligibleResultId;
  const solve = entry.solves.find((s) => s.resultRevisionId === resultId);
  if (entry.participantId !== accountId || !resultId || !solve || !resultMet(solve)) return null;
  const prior = entry.noveltyCheck.filter((c) => c.resultRevisionId === resultId);
  const novelty = choices.novelty && !prior.length;
  const canVerify = entry.leanDiscipline !== 'other' && !entry.verified?.some((c) => c.resultRevisionId === resultId);
  const verify = choices.verify && canVerify;
  if (!novelty && !verify) return null;
  return {
    checks: { ...choices, novelty, verify },
    attemptId: entry.attemptId,
    resultId,
    accountId,
    target: entry.problem.target,
    ...(!novelty && !prior.length ? { manual: 'novelty' } : !verify && canVerify ? { manual: 'verify' } : {}),
    found: prior.some((c) => checkNoveltyHeadline(c).found),
  };
}

export type AutomaticCheck = {
  run: SolvedRun;
  complete: boolean;
  skipped?: boolean;
  defer?: () => void;
  announcedWait: boolean;
  retry: string;
  onNovelty: (check: NoveltyCheck) => void;
  onVerification: (status: string) => void;
};
type Deferred = (exitCode: number) => Promise<void>;
type CheckCommand = Extract<LaunchCommand, { kind: 'verify' | 'novelty' }>;
type Actions = {
  name: string;
  signal: AbortSignal;
  line: (message: string) => Promise<void>;
  execute: (command: CheckCommand, check: AutomaticCheck) => Promise<number>;
  waiting?: Deferred[];
};

export async function afterSolve(run: SolvedRun, actions: Actions) {
  const { name, signal, line, execute, waiting } = actions;
  const { providers } = run.checks;
  const selector = run.attemptId;
  const single = providers?.length === 1 ? providers[0] : undefined;
  const manual = (kind: 'novelty' | 'verify') => {
    const verify = kind === 'verify';
    const flags = verify
      ? (providers ?? []).map((p) => ' --provider ' + p).join('')
      : single
        ? ' --formalizer ' + single
        : '';
    return name + ' ' + kind + ' ' + selector + flags;
  };
  let next: string | null = null;
  const check = async (kind: 'novelty' | 'verify', canDefer: boolean) => {
    const verify = kind === 'verify';
    const retry = manual(kind);
    const command: CheckCommand = {
      kind,
      selector,
      yes: true,
      ...(verify && providers && { providers }),
      ...(!verify && single && { formalizer: single }),
    };
    const state: AutomaticCheck = {
      run,
      complete: false,
      announcedWait: !canDefer,
      retry,
      ...(canDefer &&
        waiting && {
          defer: () => {
            waiting.push((exitCode) =>
              exitCode === EXIT.interrupted ? line('To start the Lean check, run ' + retry) : check(kind, false)
            );
            state.complete = true;
          },
        }),
      onNovelty(saved) {
        run.found = checkNoveltyHeadline(saved).found;
        state.complete = saved.providers.every((p) => !!p.delivery.output);
      },
      onVerification(status) {
        state.complete = status !== 'incomplete';
      },
    };
    try {
      signal.throwIfAborted();
      if ((await execute(command, state)) === EXIT.ok && state.complete) {
        if (state.skipped) next ??= retry;
        return;
      }
    } catch {
      // The solve has already been delivered. Its exit status belongs to the solve alone.
    }
    next ??= retry;
    await line('To finish or start the ' + (verify ? 'Lean' : 'novelty') + ' check, run ' + retry);
  };
  if (run.checks.novelty) await check('novelty', false);
  if (run.checks.verify && run.found && !run.checks.forceVerify) {
    await line('Skipping the Lean check because the novelty check found an earlier answer.');
    return next ?? manual('verify');
  }
  if (run.checks.verify) await check('verify', true);
  return next ?? (run.manual ? manual(run.manual) : null);
}

export async function leanLock(root: string, signal: AbortSignal, auto?: AutomaticCheck, line?: Actions['line']) {
  for (;;) {
    signal.throwIfAborted();
    try {
      return await acquirePathLock(root, path.join(root, 'verify'));
    } catch (error) {
      if (!(error instanceof PathLockBusy) || !auto) throw error;
      if (!auto.announcedWait) {
        await line?.('Waiting for the other Lean check on this computer. To run this one later, use ' + auto.retry);
        auto.announcedWait = true;
      }
      if (auto.defer) {
        auto.defer();
        return null;
      }
      await delay(500, undefined, { signal });
    }
  }
}
