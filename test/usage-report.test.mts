// Client #32 requirement (2) pricing (#48 B03): spend so far from the private ledger, with synthetic usage only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { UsageLedger } from '../src/providers/usage-ledger.ts';
import {
  buildUsageReport,
  readUsageReport,
  spendLines,
  spendPricingAsOf,
  spendRates,
} from '../src/providers/usage-report.ts';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const thread = 'thread-1';
const turn = 'turn-1';
const codex = (id: string, input: number, cached: number, write: number, output: number, reasoning: number) => ({
  method: 'rawResponse/completed',
  params: {
    threadId: thread,
    turnId: turn,
    responseId: id,
    usage: {
      inputTokens: input,
      cachedInputTokens: cached,
      cacheWriteInputTokens: write,
      outputTokens: output,
      reasoningOutputTokens: reasoning,
      totalTokens: input + output,
    },
    usageMetadata: null,
  },
});
const terminal = { method: 'turn/completed', params: { threadId: thread, turn: { id: turn, status: 'completed' } } };
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

test('Codex: per-request long context, disjoint cache categories, reasoning priced once, lifetime range', () => {
  const ledger = new UsageLedger('codex');
  // Short request: 10,000 ordinary + 80,000 cache read + 10,000 cache write; 2,000 output incl. 1,500 reasoning.
  ledger.observe(codex('resp_1', 100_000, 80_000, 10_000, 2_000, 1_500));
  // Long request (prompt above 272K): 50,000 ordinary + 250,000 cache read; 1,000 output.
  ledger.observe(codex('resp_2', 300_000, 250_000, 0, 1_000, 0));
  ledger.observe(terminal);
  const report = buildUsageReport(ledger.report(), bytes(ledger.report()), 'gpt-6-astra', 'gpt-6-astra');
  assert.equal(report.kind, 'subscription_api_equivalent');
  const paid = buildUsageReport(ledger.report(), bytes(ledger.report()), 'gpt-6-astra', 'gpt-6-astra', true);
  assert.equal(paid.kind, 'api_key_list_price');
  assert.deepEqual(paid.estimateMicrousd, report.estimateMicrousd);
  assert.match(spendLines(paid)[0]!, /estimated at API list rates/);
  assert.doesNotMatch(spendLines(paid)[0]!, /subscription|API-equivalent/);
  assert.equal(report.pricing.asOf, spendPricingAsOf);
  assert.equal(report.pricedResponses, 2);
  assert.equal(report.longContextResponses, 1);
  assert.deepEqual(report.estimateMicrousd, {
    // $10/M × 10,000 + $20/M × 50,000 (long-context rate applies to that request only).
    ordinaryInput: 100_000 + 1_000_000,
    // $1/M × 80,000 + $2/M × 250,000.
    cacheRead: 80_000 + 500_000,
    // 10,000 writes at $12.50/M (30m) to $25/M (12h): lifetime unknown, so a range.
    cacheWrite: { low: 125_000, high: 250_000 },
    // $50/M × 2,000 + $75/M × 1,000. Reasoning is inside output: never priced again.
    output: 100_000 + 75_000,
    total: { low: 1_980_000, high: 2_105_000 },
  });
  assert.equal(report.tokens.reasoning, 1_500);
  assert.equal(report.lowerBound, false);
  assert.deepEqual(report.assumptions, [
    'Standard tier assumed: the harness reports no service tier',
    'cache-write lifetime unknown: priced from the 30-minute (low) to the 12-hour (high) write rate',
  ]);
  assert.equal(report.ledgerSha256, createHash('sha256').update(bytes(ledger.report())).digest('hex'));
  const text = spendLines(report).join('\n');
  assert.match(text, /^Spend so far: \$1\.98–\$2\.11 — subscription API-equivalent estimate at Standard rates/);
  assert.match(text, /not a charge, invoice or forecast/);
  assert.match(text, /cache writes \$0\.13–\$0\.25/);
  // Half-up cents in integer arithmetic: $0.175 → $0.18 and $2.105 → $2.11.
  assert.match(text, /output \$0\.18\./);
  assert.match(text, /reasoning 1,500, included in output/);
  assert.doesNotMatch(text, /remaining|to finish|balance|credit/i);
});

const claudeMessage = (id: string, model: string, usage: Record<string, unknown>) => ({
  type: 'assistant',
  message: { id, model, usage, content: [] },
});
const success = { type: 'result', subtype: 'success', is_error: false };

test('Claude Code: reported write lifetimes price exactly; Haiku long context is per request', () => {
  const ledger = new UsageLedger('claude_code');
  ledger.observe(
    claudeMessage('msg_1', 'claude-opus-5-5', {
      input_tokens: 1_000,
      cache_read_input_tokens: 10_000,
      cache_creation_input_tokens: 3_000,
      cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 1_000 },
      output_tokens: 500,
      service_tier: 'standard',
    })
  );
  ledger.observe(success);
  const opus = buildUsageReport(ledger.report(), bytes(1), 'claude-opus-5-5', 'claude-opus-5-5');
  // $4/M × 1,000 + $0.20/M × 10,000 + ($5/M × 2,000 + $8/M × 1,000) + $20/M × 500.
  assert.deepEqual(opus.estimateMicrousd!.total, { low: 34_000, high: 34_000 });
  assert.deepEqual(opus.assumptions, []);

  // #193: Opus 5.6 is priced at Opus 5.5's rates, dated when the owner set them.
  const ledger56 = new UsageLedger('claude_code');
  ledger56.observe(
    claudeMessage('msg_1', 'claude-opus-5-6', {
      input_tokens: 1_000,
      cache_read_input_tokens: 10_000,
      cache_creation_input_tokens: 3_000,
      cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 1_000 },
      output_tokens: 500,
      service_tier: 'standard',
    })
  );
  ledger56.observe(success);
  const opus56 = buildUsageReport(ledger56.report(), bytes(1), 'claude-opus-5-6', 'claude-opus-5-6');
  assert.deepEqual(opus56.estimateMicrousd!.total, { low: 34_000, high: 34_000 });
  assert.equal(opus56.pricing.known, true);
  assert.equal(opus56.pricing.asOf, '2026-12-21');

  // Fable and Mythos 5.2 share standard rates across the full context window.
  for (const model of ['claude-fable-5-2', 'claude-mythos-5-2']) {
    const ledger = new UsageLedger('claude_code');
    ledger.observe(
      claudeMessage('msg_1', model, {
        input_tokens: 1_000,
        cache_read_input_tokens: 240_000,
        cache_creation_input_tokens: 9_000,
        cache_creation: { ephemeral_5m_input_tokens: 6_000, ephemeral_1h_input_tokens: 3_000 },
        output_tokens: 2_000,
        service_tier: 'standard',
      })
    );
    ledger.observe(success);
    const report = buildUsageReport(ledger.report(), bytes(3), model, model);
    assert.equal(report.pricing.known, true);
    assert.equal(report.pricing.asOf, '2026-11-18');
    assert.equal(report.unpricedResponses, 0);
    assert.equal(report.longContextResponses, 0);
    // $8/M × 1,000 + $0.20/M × 240,000 + ($10/M × 6,000 + $16/M × 3,000) + $40/M × 2,000.
    assert.deepEqual(report.estimateMicrousd, {
      ordinaryInput: 8_000,
      cacheRead: 48_000,
      cacheWrite: { low: 108_000, high: 108_000 },
      output: 80_000,
      total: { low: 244_000, high: 244_000 },
    });
  }

  const haiku = new UsageLedger('claude_code');
  const usage = (ordinary: number, read: number) => ({
    input_tokens: ordinary,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    output_tokens: 1_000,
    service_tier: 'standard',
  });
  haiku.observe(claudeMessage('msg_1', 'claude-haiku-5-5', usage(50_000, 40_000)));
  // The prompt including cache reads is 110,000 tokens: above the 100,000-token threshold.
  haiku.observe(claudeMessage('msg_2', 'claude-haiku-5-5', usage(50_000, 60_000)));
  haiku.observe(success);
  const report = buildUsageReport(haiku.report(), bytes(2), 'claude-haiku-5-5', 'claude-haiku-5-5');
  assert.equal(report.longContextResponses, 1);
  // Short: $0.10/M × 50,000 + $0.01/M × 40,000 + $0.50/M × 1,000; long: 5× in every category.
  assert.equal(report.estimateMicrousd!.ordinaryInput, 5_000 + 25_000);
  assert.equal(report.estimateMicrousd!.cacheRead, 400 + 3_000);
  assert.equal(report.estimateMicrousd!.output, 500 + 2_500);
});

test('Uncertain tier, mismatched or unknown models and incomplete accounting are never guessed', () => {
  const ledger = new UsageLedger('claude_code');
  const usage = (tier: string | undefined) => ({
    input_tokens: 1_000,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 100,
    ...(tier ? { service_tier: tier } : {}),
  });
  ledger.observe(claudeMessage('msg_1', 'claude-sonnet-5-5', usage('priority')));
  ledger.observe(claudeMessage('msg_2', 'claude-sonnet-5-5', usage(undefined)));
  ledger.observe(claudeMessage('msg_3', 'claude-haiku-5-5', usage('standard')));
  ledger.observe(success);
  const report = buildUsageReport(ledger.report(), bytes(3), 'claude-sonnet-5-5', 'claude-sonnet-5-5');
  // A non-Standard reported tier and a response from another model are unpriced; a missing tier is an assumption.
  assert.equal(report.pricedResponses, 1);
  assert.equal(report.unpricedResponses, 2);
  assert.equal(report.lowerBound, true);
  assert(report.assumptions.includes('Standard tier assumed: the harness reports no service tier'));
  assert.match(spendLines(report)[0]!, / at least — /);

  const unknown = buildUsageReport(ledger.report(), bytes(3), 'unlisted-model\nPRIVATE', 'unlisted-model\nPRIVATE');
  assert.equal(unknown.estimateMicrousd, null);
  assert.equal(unknown.pricing.known, false);
  assert.deepEqual(unknown.assumptions, ['no dated rates for the observed model']);
  assert.doesNotMatch(spendLines(unknown).join('\n'), /PRIVATE|unlisted/);
  assert.match(spendLines(unknown)[0]!, /^Spend so far: no estimate \(no dated rates for the observed model\)\.$/);

  const partial = new UsageLedger('codex');
  partial.observe(codex('resp_1', 1_000, 0, 0, 10, 0));
  partial.observe({ method: 'error', params: { threadId: thread, turnId: turn, error: {}, willRetry: true } });
  partial.observe(terminal);
  const lower = buildUsageReport(partial.report(), bytes(4), 'gpt-6.1-sol', 'gpt-6.1-sol');
  assert.equal(lower.lowerBound, true);
  assert.equal(lower.accounting, 'lower_bound');
  assert.match(spendLines(lower).join('\n'), /Accounting: lower bound \(attempts_without_usage\)\./);
});

test('Provider-reported amounts are kept uninterpreted and only counted', () => {
  const ledger = new UsageLedger('codex');
  const frame = codex('resp_1', 1_000, 0, 0, 10, 0);
  ledger.observe({ ...frame, params: { ...frame.params, usageMetadata: { amount: '0.0123', metadata: {} } } });
  ledger.observe(codex('resp_2', 1_000, 0, 0, 10, 0));
  ledger.observe(terminal);
  const entries = ledger.report().responses;
  assert.equal(entries[0]!.reportedAmount, '0.0123');
  assert.equal(entries[1]!.reportedAmount, null);
  const report = buildUsageReport(ledger.report(), bytes(5), 'gpt-6.1-sol', 'gpt-6.1-sol');
  assert.equal(report.providerReportedAmounts, 1);
  assert.doesNotMatch(spendLines(report).join('\n'), /0\.0123/);
});

test('B03 r1 regressions: reroutes, zero writes, web calls, legacy ledgers', () => {
  const ledger = new UsageLedger('codex');
  ledger.observe(codex('resp_1', 100_000, 0, 0, 1_000, 0));
  ledger.observe(terminal);
  // A Codex execution whose reported model differs from the request (reroute): no response is attributable.
  const rerouted = buildUsageReport(ledger.report(), bytes(6), 'gpt-6-luna', 'gpt-6-astra');
  assert.equal(rerouted.pricedResponses, 0);
  assert.equal(rerouted.estimateMicrousd, null);
  assert.deepEqual(rerouted.assumptions, ['the reported model changed during the execution: responses unpriced']);
  assert.equal(rerouted.lowerBound, true);
  // No cache writes: no lifetime assumption, and the write cost is exactly zero.
  const plain = buildUsageReport(ledger.report(), bytes(6), 'gpt-6-astra', 'gpt-6-astra');
  assert.deepEqual(plain.assumptions, ['Standard tier assumed: the harness reports no service tier']);
  assert.deepEqual(plain.estimateMicrousd!.cacheWrite, { low: 0, high: 0 });
  assert.equal(plain.lowerBound, false);

  // Web tool calls have their own fees: the token estimate names them and becomes a lower bound.
  const web = new UsageLedger('codex');
  web.observe({
    method: 'rawResponseItem/completed',
    params: { threadId: thread, turnId: turn, item: { type: 'web_search_call', id: 'ws-1', status: 'completed' } },
  });
  web.observe(codex('resp_1', 1_000, 0, 0, 10, 0));
  web.observe(terminal);
  const w = buildUsageReport(web.report(), bytes(7), 'gpt-6-luna', 'gpt-6-luna');
  assert(w.assumptions.includes('1 web tool calls not priced: token costs only'));
  assert.equal(w.lowerBound, true);

  // A ledger written before reportedAmount existed counts no provider amounts.
  const legacy = ledger.report();
  const stripped = {
    ...legacy,
    responses: legacy.responses.map(({ reportedAmount: _omit, ...entry }) => entry),
  } as unknown as typeof legacy;
  assert.equal(buildUsageReport(stripped, bytes(8), 'gpt-6-astra', 'gpt-6-astra').providerReportedAmounts, 0);
});

test('B03 r2 regressions: unattributed Claude models, drained reroutes, validated retained reports', async () => {
  // A Claude response without its own model is not attributable to the execution's model.
  const claudeLedger = new UsageLedger('claude_code');
  claudeLedger.observe({
    type: 'assistant',
    message: {
      id: 'msg_1',
      usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
      content: [],
    },
  });
  claudeLedger.observe(success);
  const c = buildUsageReport(claudeLedger.report(), bytes(9), 'claude-opus-5-5', 'claude-opus-5-5');
  assert.equal(c.pricedResponses, 0);
  assert.equal(c.lowerBound, true);

  // A reroute announced in the capture (for example while the process drained) leaves Codex responses unpriced,
  // even when the outcome's model still equals the request. A same-model buffering notice changes nothing.
  const drained = new UsageLedger('codex');
  drained.observe(codex('resp_1', 1_000, 0, 0, 10, 0));
  drained.observe({ method: 'model/safetyBuffering/updated', params: { threadId: thread, model: 'gpt-6-astra' } });
  drained.observe(terminal);
  assert.equal(buildUsageReport(drained.report(), bytes(10), 'gpt-6-astra', 'gpt-6-astra').pricedResponses, 1);
  drained.observe({ method: 'model/rerouted', params: { threadId: thread, toModel: 'gpt-6-luna' } });
  assert.deepEqual(drained.report().announcedModels, ['gpt-6-astra', 'gpt-6-luna']);
  const d = buildUsageReport(drained.report(), bytes(10), 'gpt-6-astra', 'gpt-6-astra');
  assert.equal(d.pricedResponses, 0);
  assert.deepEqual(d.assumptions, ['the reported model changed during the execution: responses unpriced']);

  // Retained reports are read only when well-formed and bound to the ledger beside them.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-report-'));
  try {
    const ledgerBytes = Buffer.from(JSON.stringify(drained.report()));
    const report = buildUsageReport(drained.report(), ledgerBytes, 'gpt-6-astra', 'gpt-6-astra');
    const write = (name: string, value: string | Buffer) =>
      fs.writeFile(path.join(directory, name), value, { mode: 0o600 });
    await write('usage-ledger.json', ledgerBytes);
    await write('usage-report.json', JSON.stringify(report));
    assert.deepEqual(await readUsageReport(directory), report);
    await fs.rm(path.join(directory, 'usage-report.json'));
    await write('usage-report.json', JSON.stringify({ ...report, reasons: undefined }));
    assert.equal(await readUsageReport(directory), null);
    await fs.rm(path.join(directory, 'usage-report.json'));
    await write('usage-report.json', JSON.stringify({ ...report, ledgerSha256: '0'.repeat(64) }));
    assert.equal(await readUsageReport(directory), null);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('B03 r3 regressions: legacy ledgers, labelled spend blocks, own-property rates', () => {
  const ledger = new UsageLedger('codex');
  ledger.observe(codex('resp_1', 1_000, 0, 0, 10, 0));
  ledger.observe(terminal);
  // A Codex ledger written before announcedModels existed cannot establish model continuity.
  const { announcedModels: _omit, ...legacy } = ledger.report();
  const report = buildUsageReport(legacy, bytes(11), 'gpt-6-astra', 'gpt-6-astra');
  assert.equal(report.pricedResponses, 0);
  assert.deepEqual(report.assumptions, [
    'model continuity unknown (the ledger predates model-change evidence): responses unpriced',
  ]);
  // Each block names its provider and role in the same write.
  const priced = buildUsageReport(ledger.report(), bytes(11), 'gpt-6-astra', 'gpt-6-astra');
  assert.match(spendLines(priced, 'OpenAI initial solve')[0]!, /^OpenAI initial solve — Spend so far: \$0\.01 — /);
  // A reported model name can never select an inherited object member.
  for (const name of ['constructor', 'toString', '__proto__'])
    assert.equal(buildUsageReport(ledger.report(), bytes(11), name, name).pricing.known, false);
});

test('Responses with conflicting repeated usage reports are unpriced, never a minimum', () => {
  const ledger = new UsageLedger('codex');
  ledger.observe(codex('resp_1', 1_000, 0, 0, 100, 0));
  ledger.observe(codex('resp_1', 1_000, 0, 0, 1_000, 0));
  ledger.observe(codex('resp_2', 1_000, 0, 0, 10, 0));
  ledger.observe(terminal);
  assert.equal(ledger.report().responses[0]!.conflict, true);
  const report = buildUsageReport(ledger.report(), bytes(12), 'gpt-6-astra', 'gpt-6-astra');
  assert.equal(report.pricedResponses, 1);
  assert.equal(report.unpricedResponses, 1);
  // Only resp_2 is priced: $10/M × 1,000 + $50/M × 10.
  assert.deepEqual(report.estimateMicrousd!.total, { low: 10_500, high: 10_500 });
  assert.equal(report.lowerBound, true);
});

test('Codex: the cache-write lifetime split in its usage metadata prices the writes exactly (#67 H07)', () => {
  const split = (id: string, write: number, thirty: number, twelve: number) => {
    const frame = codex(id, 100_000, 80_000, write, 2_000, 0);
    return {
      ...frame,
      params: {
        ...frame.params,
        usageMetadata: {
          amount: null,
          metadata: {
            input_tokens_details: { cache_write_tokens_details: { ttl_30m_tokens: thirty, ttl_12h_tokens: twelve } },
          },
        },
      },
    };
  };
  const ledger = new UsageLedger('codex');
  ledger.observe(split('resp_1', 10_000, 6_000, 4_000));
  ledger.observe(terminal);
  const report = buildUsageReport(ledger.report(), bytes(ledger.report()), 'gpt-6-astra', 'gpt-6-astra');
  // $12.50/M × 6,000 (30m) + $25/M × 4,000 (12h): known, so no range and no assumption about it.
  assert.deepEqual(report.estimateMicrousd!.cacheWrite, { low: 175_000, high: 175_000 });
  assert(!report.assumptions.some((assumption) => assumption.includes('lifetime unknown')));
  // A split that does not add up to the writes is not used: the lifetime stays unknown.
  const wrong = new UsageLedger('codex');
  wrong.observe(split('resp_1', 10_000, 6_000, 3_000));
  wrong.observe(terminal);
  const ranged = buildUsageReport(wrong.report(), bytes(wrong.report()), 'gpt-6-astra', 'gpt-6-astra');
  assert.deepEqual(ranged.estimateMicrousd!.cacheWrite, { low: 125_000, high: 250_000 });
});

test('the delivered estimate is the usage report, complete only when fully known, else its lower bound (#67 H07)', async () => {
  const { writeUsageReport } = await import('./helpers/launch-native.mts');
  const { deliveredEstimate } = await import('../src/providers/usage-report.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-delivered-'));
  try {
    let n = 0;
    const estimate = async (
      change: Record<string, unknown> | null,
      searches: { searchCalls: number; failedSearchCalls: number; fetchCalls?: number; returned?: boolean } = {
        searchCalls: 0,
        failedSearchCalls: 0,
      },
      provider: 'openai' | 'anthropic' = 'anthropic'
    ) => {
      const dir = path.join(root, `execution-${n++}`);
      await fs.mkdir(dir, { mode: 0o700 });
      if (change) await writeUsageReport(dir, change);
      return deliveredEstimate(dir, provider, { returned: true, fetchCalls: 0, ...searches });
    };
    const asOf = '2026-11-07';
    const exact = {
      estimateMicrousd: {
        ordinaryInput: 100,
        cacheRead: 0,
        cacheWrite: { low: 0, high: 0 },
        output: 200,
        total: { low: 300, high: 300 },
      },
    };
    // Lifetimes unknown (a range): the low end, a lower bound; each search at $0.01.
    assert.deepEqual(await estimate({}, { searchCalls: 2, failedSearchCalls: 0 }), {
      amountMicrousd: 20_300,
      completeness: 'lower_bound',
      pricingAsOf: asOf,
    });
    // Everything known: complete.
    assert.deepEqual(await estimate(exact), { amountMicrousd: 300, completeness: 'complete', pricingAsOf: asOf });
    // A failed Anthropic search is unbilled; a failed OpenAI one is unknown, so the sum is only a lower bound.
    assert.deepEqual(await estimate(exact, { searchCalls: 3, failedSearchCalls: 1 }), {
      amountMicrousd: 20_300,
      completeness: 'complete',
      pricingAsOf: asOf,
    });
    assert.equal(
      (await estimate(exact, { searchCalls: 3, failedSearchCalls: 1 }, 'openai'))!.completeness,
      'lower_bound'
    );
    // An execution that stopped may have started searches whose result never came: none is counted.
    assert.deepEqual(await estimate(exact, { searchCalls: 2, failedSearchCalls: 0, returned: false }), {
      amountMicrousd: 300,
      completeness: 'lower_bound',
      pricingAsOf: asOf,
    });
    // Web fetches are no search: the report's count of web tool calls is not priced.
    const webCalls = { ...exact, assumptions: ['4 web tool calls not priced: token costs only'] };
    assert.deepEqual(await estimate(webCalls, { searchCalls: 0, failedSearchCalls: 0, fetchCalls: 4 }), {
      amountMicrousd: 300,
      completeness: 'complete',
      pricingAsOf: asOf,
    });
    // A web call the adapter could not classify may have been a billed search: only a lower bound.
    assert.equal(
      (await estimate(webCalls, { searchCalls: 1, failedSearchCalls: 0, fetchCalls: 2 }))!.completeness,
      'lower_bound'
    );
    // Claude Code's helper requests beyond the identified responses: what is certain, a lower bound.
    assert.equal(
      (await estimate({ ...exact, accounting: 'lower_bound', reasons: ['aggregate_exceeds_responses'] }))!.completeness,
      'lower_bound'
    );
    // Nothing priced, whether no response was identified or none could be priced: nothing is stated.
    assert.equal(
      await estimate({ estimateMicrousd: null, unpricedResponses: 2 }, { searchCalls: 1, failedSearchCalls: 0 }),
      null
    );
    for (const reasons of [['no_responses'], ['no_responses', 'attempts_without_usage'], ['aggregate_only']])
      assert.equal(await estimate({ estimateMicrousd: null, responses: 0, accounting: 'unavailable', reasons }), null);
    // No report: nothing can be stated.
    assert.equal(await estimate(null), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('gpt-6.3-astra is priced at the Standard list rates checked on its release day, the same as 6.2 Astra', () => {
  // OpenAI pricing page, 2026-12-11: identical to gpt-6.2-astra in every Standard column, short and long context.
  const { asOf, ...rates } = spendRates['gpt-6.3-astra']!;
  const { asOf: earlier, ...previous } = spendRates['gpt-6.2-astra']!;
  assert.deepEqual([rates, asOf, earlier], [previous, '2026-12-11', '2026-11-30']);
  const ledger = new UsageLedger('codex');
  ledger.observe(codex('resp_1', 100_000, 80_000, 10_000, 2_000, 1_500));
  ledger.observe(terminal);
  const report = buildUsageReport(ledger.report(), bytes(ledger.report()), 'gpt-6.3-astra', 'gpt-6.3-astra');
  assert.deepEqual([report.pricing.known, report.pricing.asOf, report.unpricedResponses], [true, '2026-12-11', 0]);
});

test('gpt-6.2-astra is priced at its own Standard list rates and dated when they were checked', () => {
  // OpenAI pricing page, 2026-11-30: $8 / $0.40 cached / $10 30m write / $20 12h write / $40 output per 1M tokens,
  // and $16 / $0.80 / $20 / $40 / $60 above 272K input tokens.
  assert.deepEqual(spendRates['gpt-6.2-astra'], {
    provider: 'openai',
    short: { input: 8000, read: 400, shortWrite: 10000, longWrite: 20000, output: 40000 },
    long: { input: 16000, read: 800, shortWrite: 20000, longWrite: 40000, output: 60000 },
    threshold: 272_000,
    asOf: '2026-11-30',
  });
  const ledger = new UsageLedger('codex');
  // The same requests as the gpt-6-astra case: one short, one long (prompt above 272K).
  ledger.observe(codex('resp_1', 100_000, 80_000, 10_000, 2_000, 1_500));
  ledger.observe(codex('resp_2', 300_000, 250_000, 0, 1_000, 0));
  ledger.observe(terminal);
  const report = buildUsageReport(ledger.report(), bytes(ledger.report()), 'gpt-6.2-astra', 'gpt-6.2-astra');
  assert.deepEqual(
    [report.pricing.known, report.pricing.asOf, report.pricedResponses, report.unpricedResponses],
    [true, '2026-11-30', 2, 0]
  );
  assert.equal(report.longContextResponses, 1);
  assert.deepEqual(report.estimateMicrousd, {
    // $8/M × 10,000 + $16/M × 50,000.
    ordinaryInput: 80_000 + 800_000,
    // $0.40/M × 80,000 + $0.80/M × 250,000.
    cacheRead: 32_000 + 200_000,
    // 10,000 writes at $10/M (30m) to $20/M (12h).
    cacheWrite: { low: 100_000, high: 200_000 },
    // $40/M × 2,000 + $60/M × 1,000.
    output: 80_000 + 60_000,
    total: { low: 1_352_000, high: 1_452_000 },
  });
  // Models without their own date keep the table's.
  assert.equal(
    buildUsageReport(ledger.report(), bytes(ledger.report()), 'gpt-6-astra', 'gpt-6-astra').pricing.asOf,
    spendPricingAsOf
  );
});
