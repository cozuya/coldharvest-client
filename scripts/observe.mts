// Source-only identity verification and read-only CI observation. Never an installer or merger.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { checkContract } from './contracts.mts';
import { CONTRACT_SOURCE } from '../src/service/contracts.ts';
import { captureEvidence, evidenceView, headIdentity, localSourceGit as git, hiddenIndexEntries } from './evidence.mts';

const oid = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const absolute = z.string().refine(path.isAbsolute);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const name = z.string().min(1).max(512);
const uniqueNames = z
  .array(name)
  .min(1)
  .max(64)
  .refine((values) => new Set(values).size === values.length);
const blobSchema = z.strictObject({ path: absolute, sha256: digest });
const identitySchema = z.strictObject({
  root: absolute,
  commit: oid,
  tree: oid,
  base: oid,
  contractSha256: digest,
  artifacts: z.strictObject({ tarball: blobSchema, manifest: blobSchema }).optional(),
  qualification: blobSchema.optional(),
});
const ciSchema = z.strictObject({
  repository: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/),
  runId: integer.positive(),
  workflow: z.string().regex(/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/),
  branch: name,
  event: z.enum(['push', 'workflow_dispatch']),
  runners: uniqueNames,
  jobs: z
    .array(z.strictObject({ name, steps: uniqueNames }))
    .min(1)
    .max(64)
    .refine((jobs) => new Set(jobs.map((job) => job.name)).size === jobs.length),
});
const specSchema = z.strictObject({ source: identitySchema, ci: ciSchema.optional() });
export type IdentitySpec = z.infer<typeof identitySchema>;
export type CiSpec = z.infer<typeof ciSchema>;
type Blob = z.infer<typeof blobSchema>;

class ObservationError extends Error {}
function ensure(value: unknown, code: string): asserts value {
  if (!value) throw new ObservationError(code);
}
function parse<T>(schema: z.ZodType<T>, value: unknown, code: string): T {
  const result = schema.safeParse(value);
  ensure(result.success, code);
  return result.data;
}
function sha(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
function fileHash(file: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(64 * 1024);
  try {
    for (;;) {
      const count = fs.readSync(fd, buffer);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}
function bytes(file: string, limit = 8 * 1024 * 1024): Buffer {
  const stat = fs.statSync(file);
  ensure(stat.isFile() && stat.size <= limit, 'file-not-regular-or-too-large');
  const value = fs.readFileSync(file);
  ensure(value.length <= limit, 'file-too-large');
  return value;
}
function boundFile(blob: Blob, limit?: number): Buffer {
  const value = bytes(blob.path, limit);
  ensure(sha(value) === blob.sha256, 'artifact-hash-mismatch');
  return value;
}
function json(value: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value));
  } catch {
    throw new ObservationError('invalid-json');
  }
}
const manifestSchema = z.object({ sha256: digest, hashes: z.record(z.string(), digest) });
const qualificationSchema = z.object({
  status: z.literal('passed'),
  exitCode: z.literal(0),
  liveProviderCalls: z.literal(0),
  client: z.object({ commit: oid, tree: oid, clean: z.literal(true) }),
  review: z.object({ originalBase: oid, reviewersComplete: z.literal(4), report: absolute, reportSha256: digest }),
  package: z.object({ sha256: digest, manifestSha256: digest, allFileHashesVerified: z.literal(true) }),
  log: absolute,
  logSha256: digest,
});
export type Identity = {
  commit: string;
  tree: string;
  base: string;
  clean: true;
  contractSha256: string;
  packageSha256: string | null;
  manifestSha256: string | null;
  qualification: 'not-supplied' | 'bound-passed-record';
  qualificationSha256: string | null;
};
function rejectGrafts(root: string) {
  const file = git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/grafts');
  ensure(!fs.lstatSync(file, { throwIfNoEntry: false }), 'source-grafts');
}
export function verifyIdentity(input: unknown): Identity {
  const spec = parse(identitySchema, input, 'invalid-source-spec');
  ensure(
    fs.realpathSync.native(git(spec.root, 'rev-parse', '--show-toplevel')) === fs.realpathSync.native(spec.root),
    'not-checkout-root'
  );
  rejectGrafts(spec.root);
  ensure(git(spec.root, 'rev-parse', 'HEAD') === spec.commit, 'source-commit-mismatch');
  ensure(git(spec.root, 'rev-parse', `${spec.commit}^{tree}`) === spec.tree, 'source-tree-mismatch');
  ensure(!hiddenIndexEntries(spec.root), 'source-index-hides-files');
  ensure(
    git(spec.root, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none') === '',
    'source-dirty'
  );
  try {
    git(spec.root, 'merge-base', '--is-ancestor', spec.base, spec.commit);
  } catch {
    throw new ObservationError('base-not-ancestor-or-unavailable');
  }
  ensure(spec.contractSha256 === CONTRACT_SOURCE.sha256, 'contract-pin-mismatch');
  checkContract(spec.root);
  if (spec.artifacts) {
    boundFile(spec.artifacts.tarball, 128 * 1024 * 1024);
    const manifest = parse(manifestSchema, json(boundFile(spec.artifacts.manifest)), 'invalid-package-manifest');
    ensure(manifest.sha256 === spec.artifacts.tarball.sha256, 'manifest-package-binding-mismatch');
    ensure(manifest.hashes[CONTRACT_SOURCE.artifact] === spec.contractSha256, 'manifest-contract-binding-mismatch');
  }
  if (spec.qualification) {
    ensure(spec.artifacts, 'qualification-needs-package-bindings');
    const record = parse(
      qualificationSchema,
      json(boundFile(spec.qualification)),
      'invalid-passed-qualification-record'
    );
    ensure(
      record.client.commit === spec.commit &&
        record.client.tree === spec.tree &&
        record.review.originalBase === spec.base,
      'qualification-source-binding-mismatch'
    );
    ensure(
      record.package.sha256 === spec.artifacts.tarball.sha256 &&
        record.package.manifestSha256 === spec.artifacts.manifest.sha256,
      'qualification-package-binding-mismatch'
    );
    boundFile({ path: record.review.report, sha256: record.review.reportSha256 });
    boundFile({ path: record.log, sha256: record.logSha256 }, 128 * 1024 * 1024);
  }
  // Reconcile again after artifact reads. The receipt describes an observation, not a lock.
  rejectGrafts(spec.root);
  ensure(!hiddenIndexEntries(spec.root), 'source-index-hides-files');
  ensure(
    git(spec.root, 'rev-parse', 'HEAD') === spec.commit &&
      git(spec.root, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none') === '',
    'source-changed-during-verification'
  );
  return {
    commit: spec.commit,
    tree: spec.tree,
    base: spec.base,
    clean: true,
    contractSha256: spec.contractSha256,
    packageSha256: spec.artifacts?.tarball.sha256 ?? null,
    manifestSha256: spec.artifacts?.manifest.sha256 ?? null,
    qualification: spec.qualification ? 'bound-passed-record' : 'not-supplied',
    qualificationSha256: spec.qualification?.sha256 ?? null,
  };
}

const status = z.enum(['queued', 'in_progress', 'completed', 'waiting', 'pending', 'requested']);
const runSchema = z.object({
  id: integer.positive(),
  run_attempt: integer.positive(),
  head_sha: oid,
  head_branch: name,
  head_commit: z.object({ id: oid, tree_id: oid }),
  repository: z.object({ full_name: name }),
  path: name,
  event: name,
  html_url: name,
  status,
  conclusion: z.string().nullable(),
});
const stepSchema = z.object({ name, status, conclusion: z.string().nullable() });
const jobSchema = z.object({
  id: integer.positive(),
  run_id: integer.positive(),
  run_attempt: integer.positive(),
  head_sha: oid,
  name,
  status,
  conclusion: z.string().nullable(),
  runner_name: z.string().nullable(),
  labels: z.array(z.string()),
  steps: z.array(stepSchema).default([]),
});
const pageSchema = z.object({ total_count: integer, jobs: z.array(jobSchema).max(100) });
export type CiObservation = {
  state: string;
  reasons: string[];
  runUrl: string;
  commit: string;
  tree: string;
  attempt: number | null;
  latestAttempt: number | null;
  runStatus: string | null;
  conclusion: string | null;
  jobs: z.infer<typeof jobSchema>[];
};
export type Get = (endpoint: string) => Promise<unknown>;
export async function observeCi(
  input: unknown,
  identity: Pick<Identity, 'commit' | 'tree'>,
  get: Get
): Promise<CiObservation> {
  const spec = parse(ciSchema, input, 'invalid-ci-spec');
  parse(z.object({ commit: oid, tree: oid }), identity, 'invalid-ci-source');
  const result: CiObservation = {
    state: 'unavailable',
    reasons: [],
    runUrl: `https://github.com/${spec.repository}/actions/runs/${spec.runId}`,
    commit: identity.commit,
    tree: identity.tree,
    attempt: null,
    latestAttempt: null,
    runStatus: null,
    conclusion: null,
    jobs: [],
  };
  const endpoint = `repos/${spec.repository}/actions/runs/${spec.runId}`;
  const readRun = async () => {
    const run = parse(runSchema, await get(endpoint), 'invalid-run-response');
    // GET run returns the canonical URL even on reruns; run_attempt below binds
    // the attempt-specific jobs. A UI attempt link is not the API's html_url.
    ensure(
      run.id === spec.runId && run.repository.full_name === spec.repository && run.html_url === result.runUrl,
      'ci-run-binding-mismatch'
    );
    ensure(
      run.head_sha === identity.commit &&
        run.head_commit.id === identity.commit &&
        run.head_commit.tree_id === identity.tree,
      'ci-source-binding-mismatch'
    );
    ensure(
      run.head_branch === spec.branch && run.event === spec.event && run.path.split('@')[0] === spec.workflow,
      'ci-workflow-binding-mismatch'
    );
    return run;
  };
  try {
    const before = await readRun();
    result.attempt = before.run_attempt;
    result.runStatus = before.status;
    result.conclusion = before.conclusion;
    let total: number | undefined;
    for (let page = 1; page <= 20; page++) {
      const data = parse(
        pageSchema,
        await get(`${endpoint}/attempts/${before.run_attempt}/jobs?per_page=100&page=${page}`),
        'invalid-jobs-response'
      );
      ensure(total === undefined || total === data.total_count, 'job-count-changed');
      total = data.total_count;
      for (const job of data.jobs) {
        ensure(
          job.run_id === spec.runId && job.run_attempt === before.run_attempt && job.head_sha === identity.commit,
          'job-attempt-or-source-mismatch'
        );
        ensure(!result.jobs.some((prior) => prior.id === job.id), 'duplicate-job-page');
        result.jobs.push(job);
      }
      ensure(result.jobs.length <= total, 'job-count-mismatch');
      if (result.jobs.length === total) break;
      ensure(data.jobs.length > 0 && page < 20, 'incomplete-job-pages');
    }
    const after = await readRun();
    result.latestAttempt = after.run_attempt;
    result.runStatus = after.status;
    result.conclusion = after.conclusion;
    if (
      before.run_attempt !== after.run_attempt ||
      before.status !== after.status ||
      before.conclusion !== after.conclusion
    ) {
      result.state = 'changed-during-observation';
      result.reasons.push('rerun-or-status-change; observe again');
      return result;
    }
    for (const expected of spec.jobs) {
      const matches = result.jobs.filter((job) => job.name === expected.name);
      if (matches.length !== 1) {
        result.reasons.push(matches.length ? 'ambiguous-required-job' : 'missing-required-job');
        continue;
      }
      for (const required of expected.steps) {
        const matchesSteps = matches[0]!.steps.filter((step) => step.name === required);
        if (matchesSteps.length !== 1)
          result.reasons.push(matchesSteps.length ? 'ambiguous-required-step' : 'missing-required-step');
        else if (matchesSteps[0]!.status !== 'completed' || matchesSteps[0]!.conclusion !== 'success')
          result.reasons.push(
            `required-step-${matchesSteps[0]!.conclusion === 'skipped' ? 'skipped' : 'not-successful'}`
          );
      }
    }
    if (after.status !== 'completed') {
      result.state = after.status;
      return result;
    }
    if (after.conclusion !== 'success') {
      result.state =
        after.conclusion === 'cancelled' ? 'cancelled' : after.conclusion === 'skipped' ? 'skipped' : 'failed';
      return result;
    }
    for (const job of result.jobs) {
      if (job.status !== 'completed' || job.conclusion !== 'success')
        result.reasons.push(job.conclusion === 'skipped' ? 'job-skipped' : 'job-not-successful');
      // A GitHub-hosted job is named by its image label (`ubuntu-24.04`); a self-hosted one by its runner's name.
      const allowed = job.labels.includes('self-hosted')
        ? !!job.runner_name && spec.runners.includes(job.runner_name)
        : !!job.runner_name && job.labels.some((label) => spec.runners.includes(label));
      if (!allowed) result.reasons.push('unexpected-or-unassigned-runner');
    }
    result.reasons = [...new Set(result.reasons)];
    result.state = result.reasons.length ? 'incomplete' : 'success';
  } catch (error) {
    const reason = error instanceof ObservationError ? error.message : 'api-unavailable';
    result.state =
      reason.includes('binding-mismatch') || reason === 'job-attempt-or-source-mismatch' ? 'stale' : 'unavailable';
    result.reasons.push(reason);
  }
  return result;
}

function writeJson(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
}
function privateDirectory(parent: string): string {
  ensure(path.isAbsolute(parent), 'run-directory-must-be-absolute');
  const stat = fs.lstatSync(parent);
  ensure(
    stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      (stat.mode & 0o077) === 0 &&
      (!process.getuid || stat.uid === process.getuid()),
    'run-directory-must-be-private-and-owned'
  );
  return fs.mkdtempSync(path.join(fs.realpathSync.native(parent), 'observation-'));
}
function githubGet(directory: string): Get {
  let sequence = 0;
  return async (endpoint) => {
    const prefix = path.join(directory, `api-${++sequence}`);
    const stdout = `${prefix}.stdout`;
    const stderr = `${prefix}.stderr`;
    writeJson(`${prefix}.request.json`, { startedAt: new Date().toISOString(), method: 'GET', endpoint });
    const out = fs.openSync(stdout, 'wx', 0o600);
    const err = fs.openSync(stderr, 'wx', 0o600);
    let command;
    try {
      command = spawnSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint], {
        stdio: ['ignore', out, err],
        timeout: 60_000,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      });
    } finally {
      fs.closeSync(out);
      fs.closeSync(err);
    }
    writeJson(`${prefix}.outcome.json`, {
      endedAt: new Date().toISOString(),
      exit: command.status,
      signal: command.signal,
      error: command.error ? 'api-command-error' : null,
      stdout,
      stderr,
      stdoutSha256: fileHash(stdout),
      stderrSha256: fileHash(stderr),
    });
    ensure(!command.error && command.status === 0, 'api-command-failed');
    return json(bytes(stdout));
  };
}
export async function observe(
  specFile: string,
  parent: string,
  get?: Get
): Promise<{ receipt: string; code: number; view: string }> {
  const directory = privateDirectory(parent);
  const receipt = path.join(directory, 'receipt.json');
  let identity: Identity | null = null;
  let ci: CiObservation | null = null;
  let state = 'unavailable';
  let reason: string | null = null;
  writeJson(path.join(directory, 'started.json'), {
    startedAt: new Date().toISOString(),
    specFile,
    state: 'observing',
  });
  try {
    ensure(path.isAbsolute(specFile), 'spec-path-must-be-absolute');
    const specBytes = bytes(specFile);
    const spec = parse(specSchema, json(specBytes), 'invalid-observation-spec');
    writeJson(path.join(directory, 'spec.json'), { sha256: sha(specBytes), spec });
    identity = verifyIdentity(spec.source);
    if (spec.ci) ci = await observeCi(spec.ci, identity, get ?? githubGet(directory));
    const finalIdentity = verifyIdentity(spec.source);
    ensure(JSON.stringify(identity) === JSON.stringify(finalIdentity), 'identity-changed-during-observation');
    state = ci?.state ?? 'identity-verified';
    reason = ci?.reasons[0] ?? null;
  } catch (error) {
    state = 'unavailable';
    reason = error instanceof ObservationError ? error.message : 'identity-or-artifact-unavailable';
  }
  const code = state === 'identity-verified' || state === 'success' ? 0 : 1;
  const summary = {
    state,
    reason,
    sourceCommit: identity?.commit ?? null,
    sourceTree: identity?.tree ?? null,
    qualification: identity?.qualification ?? 'not-verified',
    runUrl: ci?.runUrl ?? null,
    attempt: ci?.attempt ?? null,
    latestAttempt: ci?.latestAttempt ?? null,
    jobs: ci?.jobs.length ?? null,
  };
  writeJson(receipt, {
    version: 1,
    observedAt: new Date().toISOString(),
    summary,
    identity,
    ci,
    directory,
    sideEffects: 'GET and local evidence only',
  });
  const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const evidence = await captureEvidence(receipt, {
    directory,
    kind: 'json',
    exitCode: code,
    source: headIdentity(toolRoot, { localObjectsOnly: true }),
    fields: Object.keys(summary).map((key) => `/summary/${key}`),
  });
  return { receipt, code, view: evidenceView(evidence) };
}
function mainEntry(): boolean {
  try {
    return !!process.argv[1] && fs.realpathSync.native(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
if (mainEntry()) {
  try {
    const args = process.argv.slice(2);
    ensure(args.length === 4 && args[0] === '--spec' && args[2] === '--run-dir', 'invalid-arguments');
    const result = await observe(args[1]!, args[3]!);
    process.stdout.write(result.view);
    process.exitCode = result.code;
  } catch {
    console.error(
      'Observation failed. Use --spec <absolute-json> --run-dir <owned-private-directory>. Retained evidence is not qualification.'
    );
    process.exitCode = 1;
  }
}
