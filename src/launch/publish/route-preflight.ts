import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { PublicationLane } from '@coldharvest/contracts/go-v2';
import { privateDirectory } from '../../providers/storage.ts';
import type { LaunchExecutor } from '../../providers/types.ts';
import { providerName } from '../../ui/names.ts';
import { PublicationRouteCheckStore, type PublicationCheckedRoute, type RouteSpend } from '../route-check.ts';
import type { LaunchTask } from '../session.ts';
import { spendBasis } from '../spend-label.ts';
import { checkPublicationAuthorRoute } from './author.ts';
import { publicationAmount, PublicationStopError } from './model.ts';
import { publicationProviderNext } from './provider-error.ts';

/** The account's retained publication route checks: their pass record and each check's own captures. */
export const publicationRouteChecksDirectory = (workParent: string) => path.join(workParent, 'author-route-checks');

async function routeChecks(workParent: string) {
  const checks = publicationRouteChecksDirectory(workParent);
  await fs.mkdir(checks, { recursive: true, mode: 0o700 });
  await privateDirectory(checks);
  return new PublicationRouteCheckStore(path.join(checks, 'last-pass.json'));
}

function checkedRoute(model: PublicationLane['profile']['model']): PublicationCheckedRoute | null {
  const { provider, modelId, effort, mode } = model;
  if (provider !== 'openai' && provider !== 'anthropic') return null;
  return { provider, modelId, effort, mode };
}

export interface AuthorRoutePreflight {
  lane: PublicationLane;
  /** The account's publication folder; the check's records and captures stay under it. */
  workParent: string;
  executor(task: LaunchTask, root: string): LaunchExecutor;
  line(message: string): Promise<unknown>;
  /** The command this run was invoked by (`ch`, `coldharvest` or `npx coldharvest`), for the hints it prints. */
  commandName: string;
  signal: AbortSignal;
  now?(): Date;
}

function spendText(spend: RouteSpend, mode: string) {
  const amount = publicationAmount(spend.microusd) + ' ' + spendBasis([mode]);
  return spend.measured ? amount : spend.microusd > 0 ? 'at least ' + amount + ', not fully measured' : 'unmeasured';
}

/**
 * #143: after consent and before the proof is prepared or a review is sent, one small task on the exact
 * publication author route, as `check --publish` runs it. Its own pass of the same route within the hour,
 * recorded only when the check's session confirmed it stopped, is reused. A failure ends on the publication stop card with the
 * provider's own reason and the check's spend.
 */
export async function requirePublicationAuthorRoute(options: AuthorRoutePreflight): Promise<void> {
  const { lane, signal } = options;
  const route = checkedRoute(lane.profile.model);
  if (!route) return;
  const now = options.now ?? (() => new Date());
  const store = await routeChecks(options.workParent);
  if (await store.recent(route, now())) return;
  signal.throwIfAborted();
  // The check's own captures are kept, as `check` keeps its route-check executions, and they are read by the
  // stop acknowledgement for native publication sessions.
  const root = await fs.mkdtemp(
    path.join(publicationRouteChecksDirectory(options.workParent), now().toISOString().replaceAll(/[:.]/gu, '-') + '-')
  );
  await options.line(
    'Checking the ' + providerName(route.provider) + ' ' + route.modelId + ' publication author with one small task…'
  );
  const result = await checkPublicationAuthorRoute(lane, (task) => options.executor(task, root), signal);
  signal.throwIfAborted();
  const spent = spendText(result.spend, route.mode);
  if (!result.passed)
    throw new PublicationStopError(
      result.message ?? 'The publication author route check did not pass.',
      'Route check: ' + spent,
      'Nothing was drafted, reviewed or published. The checked result and any saved drafts are kept.',
      result.next ??
        (result.account
          ? publicationProviderNext
          : route.mode === 'api_key'
            ? 'Check the publication provider API key and access in setup, then run publish again.'
            : 'Run ' + options.commandName + ' check --publish for the publication provider, then run publish again.')
    );
  // #179 W8l: a passed check says no amount.
  await options.line('Publication author route checked.');
  try {
    await store.passed(route, now());
  } catch {
    signal.throwIfAborted();
    await options.line('The route check pass could not be recorded. The next publish checks the route again.');
  }
}
