// U2 (go-v2.35): which carried files a replacement solve's workspace receives, and U1b's pause words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  carriedArtifactIds,
  carriedPathAllowed,
  carriedPlacements,
  carriesFiles,
  materializeCarried,
  placeCarried,
} from '../src/launch/carried.ts';
import { ProviderError } from '../src/providers/types.ts';
import type { LaunchTransfer } from '../src/launch/transfer.ts';
import { pauseWords, timeLimitLine } from '../src/launch/commands.ts';

test('U2: carried research files are written; instruction files and unsafe paths are not', () => {
  for (const allowed of ['notes/progress.md', 'proof.lean', 'a/b/c.py', 'claude.md.bak', 'docs/agents.txt'])
    assert.equal(carriedPathAllowed(allowed), true, allowed);
  for (const refused of [
    'CLAUDE.md',
    'claude.local.md',
    'notes/AGENTS.md',
    'AGENTS.override.md',
    '.claude/settings.json',
    'x/.codex/config.toml',
    '.agents/skill.md',
    '.mcp.json',
    // Case-insensitive volumes fold these to instruction names (the contract's transport path key).
    'Claude.MD',
    'AGENTſ.md',
    '../escape.txt',
    'a/./b',
    'a//b',
    '',
  ])
    assert.equal(carriedPathAllowed(refused), false, refused);
});

test('U1b: each pause reason has plain words, and the time limit names both durations', () => {
  for (const reason of [
    'usage_exhausted',
    'participant_interrupted',
    'time_limit',
    'dispatch_unknown',
    'lease_expired',
  ])
    assert.match(pauseWords(reason) ?? '', /\.$/, reason);
  assert.equal(pauseWords('something_new'), null);
  assert.equal(
    timeLimitLine({ elapsedMs: 24_000_000, deadlineMs: 24_000_000 }, 'ch'),
    'Time limit reached after 6 h 40 min. Your work is saved: run ch resume for one more session (up to 6 h 40 min), or ch close to finish here.'
  );
});

// Contract ids are UUIDs; each name maps to its own.
const ids = new Map<string, string>();
const id = (name: string) => ids.get(name) ?? (ids.set(name, randomUUID()), ids.get(name)!);
// The fake transfer writes `bytes of <name>`; each reference carries that content's real digest.
const ref = (name: string, byteLength: number) => ({
  id: id(name),
  sha256: createHash('sha256').update(`bytes of ${name}`).digest('hex'),
  byteLength,
});
function fakeTransfer(entries: { relativePath: string; artifact: ReturnType<typeof ref> }[]) {
  const written: string[] = [];
  const transfer = {
    json: async () => ({ entries }),
    downloadFile: async (artifact: { id: string }, destination: string) => {
      written.push(path.basename(destination));
      await fs.writeFile(destination, `bytes of ${[...ids].find(([, value]) => value === artifact.id)![0]}`);
    },
  } as unknown as LaunchTransfer;
  return { transfer, written };
}
const context = {
  interrupted: { cause: 'usage_exhausted', snapshot: ref('snapshot', 10), note: 'Synthetic carry note.' },
};

test('#192: a solve carries files when its stopped session kept a snapshot, or says so in a form not read here', () => {
  assert.equal(carriesFiles(context), true);
  assert.equal(carriesFiles({ interrupted: { ...context.interrupted, snapshot: null } }), false);
  assert.equal(carriesFiles({}), false);
  assert.equal(carriesFiles(null), false);
  assert.equal(carriesFiles({ interrupted: { cause: 'a cause not known here' } }), true);
});

test('U2: a carried file lands at its first place, never nested under an earlier carry', () => {
  const placed = carriedPlacements([
    { relativePath: 'notes/a.md' },
    { relativePath: 'continuation/interrupted/notes/a.md' },
    { relativePath: 'continuation/interrupted/notes/b.md' },
  ]);
  assert.deepEqual(
    [...placed],
    [
      ['notes/a.md', 0],
      ['notes/b.md', 2],
    ]
  );
});

test("U2: a nested carry never collides with the stopped session's own files", () => {
  const placed = carriedPlacements([
    // The session's own file `notes` where the earlier carry has a directory, and its own `Draft.md` beside an
    // earlier `draft.md` (one path on a case-insensitive volume): its own files win.
    { relativePath: 'notes' },
    { relativePath: 'Draft.md' },
    { relativePath: 'work/x.py' },
    { relativePath: 'continuation/interrupted/notes/a.md' },
    { relativePath: 'continuation/interrupted/draft.md' },
    { relativePath: 'continuation/interrupted/work' },
    { relativePath: 'continuation/interrupted/kept.md' },
  ]);
  assert.deepEqual([...placed.keys()], ['notes', 'Draft.md', 'work/x.py', 'kept.md']);
});

test('U2: carried files are claimed before they are written, staged under short names, and cited by id', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-carried-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const long = `${'n'.repeat(251)}.txt`;
  const { transfer, written } = fakeTransfer([
    { relativePath: `notes/${long}`, artifact: ref('one', 12) },
    { relativePath: 'CLAUDE.md', artifact: ref('two', 12) },
    { relativePath: 'proof.py', artifact: ref('three', 14) },
  ]);
  const grants: number[] = [];
  let released = 0;
  const executor = {
    reserveSolveUpload: async (_directory: string, bytes: number) => {
      grants.push(bytes);
      return { release: async () => void released++ };
    },
  };
  const result = await materializeCarried(transfer, executor, context, directory, AbortSignal.timeout(5000));
  assert.deepEqual(result, { written: 2, skipped: ['CLAUDE.md'] });
  assert.deepEqual([grants, released], [[26], 1]);
  assert(
    written.every((name) => name.length < 16),
    JSON.stringify(written)
  );
  assert.equal(await fs.readFile(path.join(directory, 'carried', 'notes', long), 'utf8'), 'bytes of one');
  assert.deepEqual(
    await carriedArtifactIds(transfer, context, AbortSignal.timeout(5000)),
    ['one', 'two', 'three'].map(id)
  );
  assert.deepEqual(await carriedArtifactIds(transfer, {}, AbortSignal.timeout(5000)), []);
  // The workspace gets its own copies, under the inert root, claimed before any byte is written; a refused claim
  // writes none.
  const scratch = path.join(directory, 'scratch');
  await fs.mkdir(scratch);
  const full = new ProviderError('storage');
  await assert.rejects(
    placeCarried(directory, scratch, async () => {
      throw full;
    }),
    (error) => error === full
  );
  assert.deepEqual(await fs.readdir(scratch), []);
  const claimed: number[] = [];
  await placeCarried(directory, scratch, async (bytes) => (claimed.push(bytes), { release: async () => {} }));
  assert.deepEqual(claimed, [26]);
  assert.equal(
    await fs.readFile(path.join(scratch, 'continuation', 'interrupted', 'proof.py'), 'utf8'),
    'bytes of three'
  );
  // A carried copy that changed, or a link where a file or the root was, refuses the session before it starts.
  const again = path.join(directory, 'again');
  await fs.mkdir(again);
  await fs.writeFile(path.join(directory, 'carried', 'proof.py'), 'bytes of four!');
  await assert.rejects(placeCarried(directory, again), ProviderError);
  await fs.writeFile(path.join(directory, 'carried', 'proof.py'), 'bytes of three');
  await fs.rm(path.join(directory, 'carried', 'proof.py'));
  await fs.symlink(path.join(directory, 'carried', 'notes', long), path.join(directory, 'carried', 'proof.py'));
  await assert.rejects(placeCarried(directory, again), ProviderError);
  await fs.rename(path.join(directory, 'carried'), path.join(directory, 'elsewhere'));
  await fs.symlink(path.join(directory, 'elsewhere'), path.join(directory, 'carried'));
  await assert.rejects(placeCarried(directory, again), ProviderError);
  // A copy left without its index (a preparation that stopped part-way) is refused too; no copy and no index is
  // simply a session without carried files.
  await fs.rm(path.join(directory, 'carried.json'));
  await assert.rejects(placeCarried(directory, again), ProviderError);
  await fs.rm(path.join(directory, 'carried'));
  await placeCarried(directory, again);
  assert.deepEqual(await fs.readdir(again), []);
});
