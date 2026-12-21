import assert from 'node:assert/strict';
import test from 'node:test';
import { usageConversionSchema, weeklyUsageText } from '@coldharvest/contracts/go-v2';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findInCaptureFromEnd } from '../src/providers/storage.ts';
import {
  lastWeeklyReading,
  weeklyReading,
  weeklyUsageShares,
  weeklyUsageSharesAcross,
  yourWeekText,
} from '../src/launch/weekly-usage.ts';

const factor = (provider: 'anthropic' | 'openai', microusdPerPercent: number) => ({
  provider,
  plan: provider === 'anthropic' ? 'Claude Ultra' : 'ChatGPT Pro',
  planMonthlyUsd: 200 as const,
  microusdPerPercent,
  estimated: true as const,
  calibration: { method: 'Synthetic.', calibratedOn: '2026-12-09', n: null, spread: null, medianCi90: null },
});
const conversion = usageConversionSchema.parse({
  format: 'coldharvest.usage-conversion.v1',
  providers: [factor('anthropic', 15_000_000), factor('openai', 9_000_000)],
});
const run = (
  provider: string,
  amountMicrousd: number | null,
  change: Partial<{ mode: 'subscription' | 'api_key'; state: string; completeness: string }> = {}
) => ({
  provider,
  mode: change.mode ?? ('subscription' as const),
  state: change.state ?? 'returned',
  estimate: amountMicrousd === undefined ? null : { amountMicrousd, completeness: change.completeness ?? 'complete' },
});

test('U3: each subscription provider gets its share of the plan week, in the contract’s words', () => {
  const shares = weeklyUsageShares(
    [
      run('anthropic', 40_000_000),
      run('anthropic', 20_000_000),
      run('openai', 18_000_000),
      // API-key spend and an execution refused before it ran are not subscription use.
      run('openai', 90_000_000, { mode: 'api_key' }),
      run('anthropic', null, { state: 'rejected_before_execution' }),
    ],
    conversion
  );
  assert.deepEqual(shares, [weeklyUsageText.share(4, 'anthropic'), weeklyUsageText.share(2, 'openai')]);
  assert.equal(
    shares[0],
    '≈4% of a Claude Ultra week (estimated; actual use varies with what else you run on your subscription)'
  );
});

test('U3: missing dollars make a lower bound, a tiny lower bound is not shown, and no conversion shows nothing', () => {
  assert.deepEqual(weeklyUsageShares([run('anthropic', 45_000_000), run('anthropic', null)], conversion), [
    weeklyUsageText.atLeastShare(3, 'anthropic'),
  ]);
  assert.deepEqual(weeklyUsageShares([run('openai', 9_000_000, { completeness: 'lower_bound' })], conversion), [
    weeklyUsageText.atLeastShare(1, 'openai'),
  ]);
  assert.deepEqual(weeklyUsageShares([run('anthropic', 1_000, { completeness: 'lower_bound' })], conversion), []);
  // An exact tiny share still reads "<1%".
  assert.deepEqual(weeklyUsageShares([run('anthropic', 1_000)], conversion), [
    weeklyUsageText.share(1_000 / 15_000_000, 'anthropic'),
  ]);
  assert.deepEqual(weeklyUsageShares([run('anthropic', 45_000_000)], null), []);
  assert.deepEqual(weeklyUsageShares([run('anthropic', 45_000_000)], undefined), []);
});

test('U3: the account’s week is read from each harness’s own reports, the latest per stream', () => {
  const reset = 1_796_000_000;
  const claude = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        unifiedWindows: { seven_day: { utilization: 0.69, resetsAt: reset, status: 'allowed' } },
      },
    }),
    JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        resetsAt: reset,
        rateLimitType: 'seven_day',
        unifiedWindows: { seven_day: { utilization: 0.71, resetsAt: reset, status: 'allowed' } },
      },
    }),
    // A five-hour report is not the week.
    JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.9, resetsAt: reset },
    }),
    '{not json "rate_limit_event"',
  ].join('\n');
  const codex = [
    JSON.stringify({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: { limitId: 'codex', primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: reset } },
      },
    }),
    // Another limit, or a shorter window, is not the account's week.
    JSON.stringify({
      method: 'account/rateLimits/updated',
      params: { rateLimits: { limitId: 'other', primary: { usedPercent: 90, windowDurationMins: 10080 } } },
    }),
    JSON.stringify({
      method: 'account/rateLimits/updated',
      params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 99, windowDurationMins: 300 } } },
    }),
  ].join('\n');
  const readings = [lastWeeklyReading(claude, 'claude')!, lastWeeklyReading(codex, 'codex')!];
  assert.deepEqual(readings, [
    { provider: 'anthropic', usedPercent: 71, resetsAt: reset * 1000 },
    { provider: 'openai', usedPercent: 40, resetsAt: reset * 1000 },
  ]);
  assert.equal(yourWeekText(readings, reset * 1000 - 1), '71% (Claude) · 40% (ChatGPT)');
  // A report naming the seven-day window, without `unifiedWindows`.
  assert.deepEqual(
    weeklyReading(
      JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.3, resetsAt: reset },
      }),
      'claude'
    ),
    { provider: 'anthropic', usedPercent: 30, resetsAt: reset * 1000 }
  );
  // #156 U3f-2: the window carries the utilization but its reset is stated beside the report's window name.
  assert.deepEqual(
    weeklyReading(
      JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed',
          rateLimitType: 'seven_day',
          resetsAt: reset,
          unifiedWindows: { seven_day: { utilization: 0.25 } },
        },
      }),
      'claude'
    ),
    { provider: 'anthropic', usedPercent: 25, resetsAt: reset * 1000 }
  );
  assert.equal(lastWeeklyReading('', 'claude'), null);
  assert.equal(yourWeekText([], 0), null);
});

test('U3: the week shown is the current window, whatever order the lanes reported in', () => {
  const day = 24 * 60 * 60 * 1000;
  const old = 10 * day,
    next = old + 7 * day;
  const at = (usedPercent: number, resetsAt: number | null) => ({
    provider: 'anthropic' as const,
    usedPercent,
    resetsAt,
  });
  // Parallel lanes in one window: the highest reading, whichever lane reported it.
  assert.equal(yourWeekText([at(15, old), at(12, old + 60_000)], old - day), '15% (Claude)');
  // Paused at the limit, resumed after the reset: the new window, not the used-up one.
  assert.equal(yourWeekText([at(100, old), at(2, next), at(99, old)], old + 1), '2% (Claude)');
  // #156 U3f-1: within the one-hour tolerance, a reading whose window has already reset is not the maximum.
  assert.equal(yourWeekText([at(99, next), at(30, next + 60_000)], next + 30_000), '30% (Claude)');
  // A window that has reset since its last reading says nothing about now.
  assert.equal(yourWeekText([at(100, old)], old + 1), null);
  // Readings that do not state their reset count only when none does.
  assert.equal(yourWeekText([at(90, null), at(4, next)], old + 1), '4% (Claude)');
  assert.equal(yourWeekText([at(9, null), at(8, null)], old), '9% (Claude)');
});

test('U3: a capture is searched from its end, a bounded chunk at a time, with its file checks', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'weekly-'));
  try {
    await fs.chmod(directory, 0o700);
    const lines = Array.from({ length: 200 }, (_, index) => `line ${index} ${'é'.repeat(index % 7)}`);
    await fs.writeFile(path.join(directory, 'stdout.ndjson'), lines.join('\n'), { mode: 0o600 });
    for (const chunk of [1, 5, 64, 1 << 20]) {
      const seen: string[] = [];
      const found = await findInCaptureFromEnd(
        directory,
        'stdout.ndjson',
        (line) => (seen.push(line), line.startsWith('line 3 ') ? line : null),
        chunk
      );
      assert.equal(found, lines[3], `chunk ${chunk}`);
      assert.deepEqual(seen, lines.slice(3).reverse(), `chunk ${chunk}`);
      const all: string[] = [];
      assert.equal(
        await findInCaptureFromEnd(directory, 'stdout.ndjson', (line) => (all.push(line), null), chunk),
        null
      );
      assert.deepEqual(all, [...lines].reverse(), `chunk ${chunk}`);
    }
    // #156 U3f-3: one line spanning many chunks is found whole.
    const long = `{"long":"${'x'.repeat(20_000)}"}`;
    await fs.writeFile(path.join(directory, 'stdout.ndjson'), ['first', long, 'last'].join('\n'), { mode: 0o600 });
    for (const chunk of [7, 4096])
      assert.equal(
        await findInCaptureFromEnd(
          directory,
          'stdout.ndjson',
          (line) => (line.startsWith('{"long"') ? line : null),
          chunk
        ),
        long
      );
    // A capture others can read is refused, as `readCapture` refuses it.
    await fs.chmod(path.join(directory, 'stdout.ndjson'), 0o644);
    await assert.rejects(findInCaptureFromEnd(directory, 'stdout.ndjson', () => null));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('0.1.25: a command of several attempts converts each with its own pinned conversion', () => {
  const recalibrated = usageConversionSchema.parse({
    format: 'coldharvest.usage-conversion.v1',
    providers: [factor('anthropic', 30_000_000)],
  });
  // 30M at 15M per percent, then 30M at 30M per percent: 2% + 1%.
  assert.deepEqual(
    weeklyUsageSharesAcross([
      { executions: [run('anthropic', 30_000_000)], conversion },
      { executions: [run('anthropic', 30_000_000)], conversion: recalibrated },
    ]),
    [weeklyUsageText.share(3, 'anthropic')]
  );
  // Usage an attempt's own conversion cannot convert makes the share a lower bound; none at all shows nothing.
  assert.deepEqual(
    weeklyUsageSharesAcross([
      { executions: [run('openai', 18_000_000)], conversion },
      { executions: [run('openai', 18_000_000)], conversion: recalibrated },
    ]),
    [weeklyUsageText.atLeastShare(2, 'openai')]
  );
  assert.deepEqual(weeklyUsageSharesAcross([{ executions: [run('openai', 18_000_000)], conversion: null }]), []);
  // An attempt whose usage could not be read makes every share a lower bound.
  assert.deepEqual(weeklyUsageSharesAcross([{ executions: [run('anthropic', 30_000_000)], conversion }], true), [
    weeklyUsageText.atLeastShare(2, 'anthropic'),
  ]);
  // One attempt reads as before.
  assert.deepEqual(
    weeklyUsageSharesAcross([{ executions: [run('anthropic', 45_000_000)], conversion }]),
    weeklyUsageShares([run('anthropic', 45_000_000)], conversion)
  );
});
