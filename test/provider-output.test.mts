import { test } from 'node:test';
import assert from 'node:assert/strict';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { parseResearch, ProviderError, type ReturnedResearch } from '../src/providers/types.ts';

for (const role of ['scout', 'quick_screen', 'novelty'] as const) {
  test(`${role}: source URLs normalize before strict contract validation without changing original research`, async () => {
    const shared = await researchFixtures();
    const output = structuredClone(shared.outputs.find((value) => value.kind === role)!);
    if (!('retrieval' in output)) throw new Error('Expected search-role fixture');
    const task = { ...shared.task, kind: role };
    if ('problemVersionId' in output) task.problemVersionId = output.problemVersionId;
    const request = { executionId: shared.task.id, task, system: 'Synthetic system', user: 'Synthetic user' };
    const candidate =
      output.kind === 'scout'
        ? output.outcome.kind === 'candidate'
          ? output.outcome.candidate
          : null
        : output.kind === 'quick_screen'
          ? output.candidate
          : null;
    const lists = [output.retrieval.sources, ...(candidate ? [candidate.sources] : [])];
    for (const raw of ['https://example.org', 'HTTPS://EXAMPLE.ORG:443/paper', 'https://example.org/é']) {
      for (const list of lists) list[0]!.url = raw;
      const value: ReturnedResearch = { result: output, files: [{ path: 'citation.txt', text: raw }] };
      const original: ReturnedResearch = structuredClone(value);
      const parsed = parseResearch(request, value);
      assert(!('format' in parsed));
      assert.deepEqual(value, original);
      assert.equal(parsed.files[0]!.text, raw);
      const normalized: any = parsed.result;
      assert.equal(normalized.retrieval.sources[0].url, new URL(raw).href);
      if (candidate)
        assert.equal((normalized.candidate ?? normalized.outcome.candidate).sources[0].url, new URL(raw).href);
    }
    for (const raw of [
      'not a URL',
      'ftp://example.org',
      'https://user:password@example.org',
      'https://example.org/' + 'é'.repeat(400),
      'https://example.org/\ud800',
    ]) {
      for (const list of lists) list[0]!.url = raw;
      assert.throws(() => parseResearch(request, { result: output, files: [] }), ProviderError);
    }
    for (const list of lists) list[0]!.url = 'https://example.org';
    for (const list of lists) {
      list.push({ ...list[0]!, url: 'https://EXAMPLE.org:443/' } as never);
      assert.throws(
        () => parseResearch(request, { result: output, files: [] }),
        ProviderError,
        'normalization cannot silently discard duplicate role/URL evidence'
      );
      list.pop();
    }
    assert.throws(() => parseResearch(request, { result: { ...output, unexpected: true }, files: [] }), ProviderError);
    assert.throws(
      () =>
        parseResearch(request, {
          result: {
            ...output,
            retrieval: { ...output.retrieval, sources: [{ ...output.retrieval.sources[0], unexpected: true }] },
          },
          files: [],
        }),
      ProviderError
    );
  });
}
