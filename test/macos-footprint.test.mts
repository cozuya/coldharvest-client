// The macOS verification job's footprint sampling policy (src/providers/macos-job.py). The job itself needs
// Darwin's coalition calls; these cases load only its sampling functions, with scripted readings, a scripted child
// and a fake clock, so the policy is checked on every platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/providers/macos-job.py', import.meta.url));

// Each case scripts what the coalition reports per read: `members` (the coalition's own count) and `sample`
// ([measured, total, complete] or 'error'). The child exits once `childExitsAfter` samples were read. Between
// ticks the job waits what remains of its 100 ms interval. Each tick records [footprint, seconds into the unknown stretch or null,
// clock].
const harness = String.raw`
import ast, json, sys

source, cases = sys.argv[1], json.loads(sys.argv[2])
tree = ast.parse(open(source).read())
wanted = {'SAMPLE_WINDOW', 'SAMPLE_PAUSES', 'UNKNOWN_SECONDS_ALLOWED', 'IncompleteSample', 'member_count',
          'footprint_scan', 'coalition_footprint', 'watch_footprint'}
nodes = [node for node in tree.body
         if (isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in wanted)
         or (isinstance(node, ast.Assign) and any(getattr(t, 'id', None) in wanted for t in node.targets))]
assert len(nodes) == len(wanted), [getattr(n, 'name', None) for n in nodes]

class Clock:
    def __init__(self): self.now = 0.0
    def monotonic(self): return self.now
    def sleep(self, seconds): self.now += seconds

results = []
for case in cases:
    clock = Clock()
    reads = {'members': 0, 'sample': 0}
    def scripted(kind):
        def read(cid):
            script = case[kind]
            at = min(reads[kind], len(script) - 1)
            reads[kind] += 1
            value = script[at]
            if value == 'error':
                raise OSError(1, 'unavailable')
            return tuple(value) if isinstance(value, list) else value
        return read
    class Child:
        def poll(self):
            after = case.get('childExitsAfter')
            return 0 if after is not None and reads['sample'] >= after else None
    namespace = {'time': clock, 'members': scripted('members'), 'sample_footprint': scripted('sample')}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), source, 'exec'), namespace)
    since, ticks = None, []
    for _ in range(case['ticks']):
        sampled_at = clock.now
        try:
            footprint, since = namespace['watch_footprint'](7, Child(), case['limit'], since)
            ticks.append([footprint, None if since is None else round(clock.now - since, 3), round(clock.now, 3)])
        except namespace['IncompleteSample']:
            ticks.append(['failed', None, round(clock.now, 3)])
            break
        # As in job(): the 100 ms interval counts the time the tick spent sampling.
        clock.sleep(max(0, .1 - (clock.now - sampled_at)))
    results.append(ticks)
print(json.dumps(results))
`;

type Tick = [number | null | 'failed', number | null, number];

function run(
  cases: Array<{ members: unknown[]; sample: unknown[]; limit: number; ticks: number; childExitsAfter?: number }>
) {
  const result = spawnSync('python3', ['-I', '-c', harness, source, JSON.stringify(cases)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Tick[][];
}

test('macOS footprint: a member that cannot be read for a moment is read again, not a job failure', () => {
  const [settles, stays, errors] = run([
    // An exiting Lean process is still counted for a few reads, then the sample is complete.
    { members: [3], sample: [...Array(5).fill([2, 100, false]), [3, 300, true]], limit: 1000, ticks: 1 },
    // Never complete: unknown ticks continue for three seconds, then the job fails.
    { members: [3], sample: [[2, 100, false]], limit: 1000, ticks: 40 },
    // Coalition accounting errors are unknown readings too, within the same bound.
    { members: ['error'], sample: [[1, 1, true]], limit: 1000, ticks: 40 },
  ]);
  assert.deepEqual(
    settles!.map((tick) => tick.slice(0, 2)),
    [[300, null]]
  );
  for (const ticks of [stays!, errors!]) {
    const failed = ticks.at(-1)!;
    assert.equal(failed[0], 'failed', JSON.stringify(ticks));
    assert.ok(ticks.slice(0, -1).every((tick) => tick[0] === null));
    // The stretch is measured from the first unknown tick's start; it fails within one tick of three seconds.
    assert.ok(failed[2] >= 3 && failed[2] < 3.3, String(failed[2]));
    // Each tick still takes one window, so the disk guard between ticks keeps its cadence.
    const spans = ticks.slice(1).map((tick, i) => tick[2] - ticks[i]![2]);
    assert.ok(Math.max(...spans) < 0.2, JSON.stringify(spans));
  }
});

test('macOS footprint: a complete sample ends the unknown stretch', () => {
  // The first window has no complete sample; the second tick's reads find one, then readings are incomplete again.
  const [result] = run([
    {
      members: [3],
      sample: [...Array(13).fill([2, 100, false]), [3, 300, true], ...Array(1000).fill([2, 100, false])],
      limit: 1000,
      ticks: 3,
    },
  ]);
  assert.deepEqual(
    result!.map((tick) => tick[0]),
    [null, 300, null],
    JSON.stringify(result)
  );
  assert.equal(result![1]![1], null);
  // The new stretch starts fresh at the third tick: it is one window old, not counted from the first tick.
  assert.ok(result![2]![1]! < 0.2, JSON.stringify(result));
});

test('macOS footprint: an overrun is caught at once, even from an incomplete sample', () => {
  const [partial, rising, exits, uncounted, complete, spike] = run([
    // The members that could be read already exceed the limit on two scans in a row: that lower bound is the
    // footprint, on the first reads.
    { members: [3], sample: [[2, 5000, false]], limit: 1000, ticks: 1 },
    {
      members: [3],
      sample: [
        [2, 5000, false],
        [2, 6000, false],
      ],
      limit: 1000,
      ticks: 1,
    },
    // The child exiting right after the over-limit reading cannot discard it.
    { members: [3], sample: [[2, 5000, false]], limit: 1000, ticks: 1, childExitsAfter: 1 },
    // Nor can a coalition count that cannot be read: the readable members still count.
    { members: ['error'], sample: [[1, 5000, false]], limit: 1000, ticks: 1 },
    { members: [3], sample: [[3, 5000, true]], limit: 1000, ticks: 1 },
    // One scan sums readings taken moments apart. An over-limit scan that the next scan does not confirm is not an
    // overrun; that complete confirming scan is the footprint.
    {
      members: [3],
      sample: [
        [2, 5000, false],
        [3, 300, true],
      ],
      limit: 1000,
      ticks: 1,
    },
  ]);
  // Readings that keep alternating between an unconfirmed spike and a complete sample are never unknown.
  const [alternating] = run([
    {
      members: [3],
      sample: Array.from({ length: 200 }, (_, i) => (i % 2 ? [3, 300, true] : [2, 5000, false])),
      limit: 1000,
      ticks: 30,
    },
  ]);
  assert.ok(
    alternating!.every((tick) => tick[0] === 300 && tick[1] === null),
    JSON.stringify(alternating)
  );
  for (const ticks of [partial, exits, uncounted, complete]) assert.deepEqual(ticks, [[5000, null, 0]]);
  assert.deepEqual(rising, [[6000, null, 0]]);
  assert.deepEqual(spike, [[300, null, 0]]);
});

test('macOS footprint: a child that has exited ends sampling without a reading', () => {
  const [result] = run([{ members: [3], sample: [[2, 100, false]], limit: 1000, ticks: 1, childExitsAfter: 1 }]);
  assert.deepEqual(
    result!.map((tick) => tick.slice(0, 2)),
    [[null, null]]
  );
  // It is noticed on the next read, not at the end of the window.
  assert.ok(result![0]![2] < 0.05, JSON.stringify(result));
});
