import { retirePublicationJournal } from './record.ts';
import { PublicationTopicConflict, publicationTopics } from './metadata.ts';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { devNull } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { githubPublicationRepoSchema, githubPublicationRepositoryIdSchema } from '@coldharvest/contracts/go-v2';
import { publishImmutable, syncDirectory } from '../../persistence/atomic-file.ts';
import { assertPublicationPaths, type PublicationPackageFile } from './package.ts';
import { publicationMetadataCheck, type CheckedPublicationPackage } from './validation.ts';

const exec = promisify(execFile);
const host = 'github.com';
const branch = 'refs/heads/main';
const maxGitHubBlobBytes = 100 * 1024 * 1024;
const maxGitHubPackBytes = 2 * 1024 * 1024 * 1024;
const authHint = 'Run gh auth login --hostname github.com and try again.';
const plain = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;
const accountSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().regex(/^[\da-z_-]+$/i),
  name: z.string().nullable(),
  email: z.string().nullable(),
});
const repositorySchema = z.object({
  id: githubPublicationRepositoryIdSchema,
  owner: z.object({ id: z.number() }),
  html_url: z.string(),
  private: z.literal(true),
  visibility: z.literal('private'),
  created_at: z.iso.datetime(),
});
const repositoryIdentity = z.object({
  id: githubPublicationRepositoryIdSchema,
  html_url: githubPublicationRepoSchema,
  owner: z.object({ id: githubPublicationRepositoryIdSchema }),
  private: z.boolean(),
});
const topicDetails = repositoryIdentity.extend({ node_id: z.string().min(1), topics: z.array(z.string()) });
const conflictSchema = z.object({
  errors: z.array(z.object({ resource: z.string(), field: z.string(), code: z.string(), message: z.string() })),
});

export interface PublicationGitHubAccount {
  readonly id: number;
  readonly login: string;
  readonly name: string;
  readonly email: string;
}

export interface PushedPublication {
  repo: string;
  createdAt: string;
  commit: string;
  visibilityAtCreation: 'private';
  githubRepositoryId: number;
  recoveryPath: string;
  recoveryWarning?: string;
  actionsWarning?: string;
  /** Initial metadata failure is reported after the independently confirmed push is handed off. */
  topicFailure?: Error;
  /** Call only after the publication history captures this receipt. Returns a cleanup warning, if any. */
  acknowledgeRecorded(): Promise<string | null>;
}

export function publicationRepositoryPrefix(login: string): string {
  return 'https://' + host + '/' + login + '/';
}

export type PublicationSlugPrompt = (input: {
  initialValue: string;
  taken: boolean;
  signal?: AbortSignal;
}) => Promise<string | null>;

export interface PublicationCreateCheck {
  about?: { description: string; topics: string[] };
  signal: AbortSignal;
  /** Returns the private, repo-specific history payload to retain alongside the Git intent. */
  validate(repo: string): string | void | Promise<string | void>;
  /** Recheck eligibility after persisting recoverable intent and just before dispatching creation. */
  checkCurrent?(): Promise<void>;
  warn?(message: string): Promise<void>;
}

export interface PublicationGitHub {
  readonly account: PublicationGitHubAccount;
  confirmTopics(
    receipt: Pick<PushedPublication, 'repo' | 'githubRepositoryId'>,
    topics: readonly string[],
    signal: AbortSignal
  ): Promise<void>;
  confirmPushed?(receipt: Pick<PushedPublication, 'repo' | 'commit' | 'githubRepositoryId'>): Promise<boolean>;
  checkPrerequisites(
    parent: string,
    files: readonly Pick<PublicationPackageFile, 'path' | 'byteLength'>[],
    signal?: AbortSignal
  ): Promise<void>;
  /** recoveryParent stays available if a push cannot be confirmed. */
  publish(
    recoveryParent: string,
    checked: CheckedPublicationPackage,
    suggestedSlug: string,
    prompt: PublicationSlugPrompt,
    check?: PublicationCreateCheck
  ): Promise<PushedPublication | null>;
}

type Push = (source: { cwd: string; commit: string; repo: string }, signal?: AbortSignal) => Promise<void>;

// The fixture transport can push to disposable Git. Production uses only GitHub HTTPS.
interface GitHubOptions {
  env?: Readonly<NodeJS.ProcessEnv>;
  push?: Push;
  signal?: AbortSignal;
}

export function publicationSlugError(slug: string): string | undefined {
  if (!/^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(slug.trim()) || /\.git$/i.test(slug.trim()))
    return 'Use 1–100 letters, digits, hyphens, underscores or periods. Choose a name other than ".", ".." or one ending in ".git".';
  return undefined;
}

export function publicationSlugSuggestion(suggestion: string, prefix: string, check: (text: string) => void): string {
  if (publicationSlugError(suggestion)) return '';
  const slug = suggestion.trim();
  try {
    check(slug);
    check(prefix + slug);
    return slug;
  } catch {
    return '';
  }
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function gitEnvironment(env: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH,
    TMPDIR: env.TMPDIR,
    SystemRoot: env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: '0',
  };
}

function childClosed(child: ChildProcess): Promise<number | null> {
  // An aborted spawn reports error before close. Wait for close before deleting its repository.
  child.on('error', () => {});
  return new Promise((resolve) => child.once('close', resolve));
}

async function settlePublicationMutation(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    timeout?: number;
    interruption?: { signal: AbortSignal; graceMs: number };
  }
): Promise<{ stdout: string; ok: boolean }> {
  // Ctrl-C still reaches the command's parent. A dispatched remote write settles in its own process group.
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const closed = childClosed(child);
  const chunks: Buffer[] = [];
  let size = 0;
  let incomplete = false;
  const stop = () => {
    if (incomplete) return;
    incomplete = true;
    if (process.platform !== 'win32' && child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch {
        // The process group may have exited while the timeout was firing.
      }
    }
    child.kill('SIGKILL');
  };
  const timer = options.timeout ? setTimeout(stop, options.timeout) : undefined;
  const interruption = options.interruption;
  let graceTimer: NodeJS.Timeout | undefined;
  const onInterrupt = () => {
    if (interruption) graceTimer = setTimeout(stop, interruption.graceMs);
  };
  if (interruption?.signal.aborted) onInterrupt();
  else interruption?.signal.addEventListener('abort', onInterrupt, { once: true });
  child.stdout.on('error', stop);
  child.stdout.on('data', (chunk: Buffer) => {
    if (incomplete) return;
    size += chunk.length;
    if (size <= 1024 * 1024) chunks.push(chunk);
    else stop();
  });
  const code = await closed;
  clearTimeout(timer);
  clearTimeout(graceTimer);
  interruption?.signal.removeEventListener('abort', onInterrupt);
  return { stdout: incomplete ? '' : Buffer.concat(chunks).toString('utf8'), ok: !incomplete && code === 0 };
}

async function gitCommand(cwd: string, env: NodeJS.ProcessEnv, args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const result = exec('git', args, { cwd, env, signal });
  const closed = childClosed(result.child);
  try {
    return (await result).stdout.trim();
  } finally {
    await closed;
    signal?.throwIfAborted();
  }
}

async function checkedBlob(
  gitDir: string,
  env: NodeJS.ProcessEnv,
  root: string,
  file: PublicationPackageFile,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const input = await open(join(root, file.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size !== file.byteLength) throw new Error('Publication file changed.');
    const hash = createHash('sha256');
    let length = 0;
    const git = spawn('git', ['hash-object', '-w', '--stdin'], {
      cwd: gitDir,
      env,
      signal,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const finished = childClosed(git);
    let oid = '';
    git.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      oid += chunk;
    });
    const copy = pipeline(
      input.createReadStream({ autoClose: false }),
      async function* (chunks) {
        for await (const chunk of chunks) {
          length += chunk.length;
          if (length > file.byteLength) throw new Error('Publication file changed.');
          hash.update(chunk);
          yield chunk;
        }
      },
      git.stdin
    );
    const [exit, transfer] = await Promise.allSettled([finished, copy]);
    signal?.throwIfAborted();
    if (
      transfer.status !== 'fulfilled' ||
      exit.status !== 'fulfilled' ||
      exit.value !== 0 ||
      length !== file.byteLength ||
      hash.digest('hex') !== file.sha256 ||
      !/^[a-f0-9]{40}$/.test(oid.trim())
    )
      throw new Error('Publication file changed.');
    return oid.trim();
  } finally {
    await input.close();
  }
}

async function publicationCommit(
  cwd: string,
  env: NodeJS.ProcessEnv,
  checked: CheckedPublicationPackage,
  account: PublicationGitHubAccount,
  signal?: AbortSignal
) {
  const git = (args: string[]) => gitCommand(cwd, env, args, signal);
  await git(['init', '--quiet', '--bare', '--object-format=sha1', '--template=', '--initial-branch=main']);
  // Feed exact checked bytes to Git plumbing, bypassing ignore rules and clean filters.
  const entries: string[] = [];
  for (const file of checked.files) {
    const oid = await checkedBlob(cwd, env, checked.root, file, signal);
    entries.push((file.executable ? '100755' : '100644') + ' ' + oid + '\t' + file.path + '\0');
  }
  await gitInput(cwd, env, ['update-index', '-z', '--index-info'], entries.join(''), signal);
  const tree = await git(['write-tree']);
  const commit = await git([
    '-c',
    'user.name=' + account.name,
    '-c',
    'user.email=' + account.email,
    '-c',
    'commit.gpgsign=false',
    'commit-tree',
    tree,
    '-m',
    'Publish checked research result',
  ]);
  await git(['update-ref', branch, commit]);
  const headers = (await git(['cat-file', 'commit', commit])).split('\n\n', 1)[0]!;
  return { commit, headers };
}

async function requirePublicationGit(cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const version = await gitCommand(cwd, env, ['--version'], signal).catch(() => '');
  signal?.throwIfAborted();
  const match = /^git version (\d+)\.(\d+)\b/.exec(version);
  if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 32))
    throw new Error('Install Git 2.32 or later for private publication.');
}

async function gitInput(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  input: string,
  signal?: AbortSignal,
  maxOutputBytes = Infinity
) {
  signal?.throwIfAborted();
  const child = spawn('git', args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = childClosed(child);
  let oversized = false;
  const countOutput = async () => {
    let size = 0;
    for await (const chunk of child.stdout) {
      size += chunk.length;
      if (size > maxOutputBytes) {
        oversized = true;
        child.kill();
        break;
      }
    }
  };
  const [exit, transferred, counted] = await Promise.allSettled([
    exited,
    pipeline(Readable.from([input]), child.stdin),
    countOutput(),
  ]);
  signal?.throwIfAborted();
  if (oversized) return false;
  if (
    exit.status !== 'fulfilled' ||
    exit.value !== 0 ||
    transferred.status !== 'fulfilled' ||
    counted.status !== 'fulfilled'
  )
    throw new Error('Git could not complete ' + args[0] + '.');
  return true;
}

function publicationPackFits(
  cwd: string,
  env: NodeJS.ProcessEnv,
  commit: string,
  signal?: AbortSignal
): Promise<boolean> {
  // An empty destination needs every object reachable from this one commit.
  return gitInput(
    cwd,
    env,
    ['pack-objects', '--stdout', '--revs', '--thin', '--delta-base-offset'],
    commit + '\n',
    signal,
    maxGitHubPackBytes
  );
}

async function syncGitTree(dir: string, signal?: AbortSignal): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await syncGitTree(path, signal);
    } else {
      if (!entry.isFile()) throw new Error('Unexpected entry in publication recovery repository.');
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    }
  }
  signal?.throwIfAborted();
  await syncDirectory(dir);
}

function safeAccountName(value: string | null, login: string) {
  const name = value?.trim();
  return name && plain.test(name) && !/[<>]/.test(name) && /[^\s'",;:\\]/u.test(name) ? name : login;
}

export async function connectPublicationGitHub(options: GitHubOptions = {}): Promise<PublicationGitHub> {
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
  };
  delete env.GH_DEBUG;
  delete env.GH_FORCE_TTY;
  delete env.DEBUG;
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  delete env.GITHUB_ENTERPRISE_TOKEN;
  const ghRead = async (args: string[], ghEnv: NodeJS.ProcessEnv = env) => {
    options.signal?.throwIfAborted();
    const result = exec('gh', args, { env: ghEnv, timeout: 30_000, signal: options.signal });
    const closed = childClosed(result.child);
    try {
      return await result;
    } finally {
      await closed;
      options.signal?.throwIfAborted();
    }
  };

  let token: string;
  try {
    const status = ['auth', 'status', '--hostname', host];
    await ghRead([...status, '--active']).catch((error: { stderr?: string }) => {
      if (!error.stderr?.includes('unknown flag: --active')) throw error;
      // Older releases may fail status for an inactive account. Authenticate the active token below.
      return ghRead(status).catch(() => null);
    });
    token = (await ghRead(['auth', 'token', '--hostname', host])).stdout.trim();
    if (!token || /\s/.test(token)) throw new Error('Invalid GitHub token.');
  } catch (error) {
    options.signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Install the GitHub CLI (gh). ' + authHint);
    const stderr = (error as { stderr?: string }).stderr;
    if (stderr && /unknown command ["']token["'] for ["']gh auth["']/i.test(stderr))
      throw new Error('Update the GitHub CLI to a version that supports gh auth token.');
    throw new Error('GitHub CLI login is unavailable. ' + authHint);
  }

  const authenticated = { ...env, GH_TOKEN: token };
  let profile: z.infer<typeof accountSchema>;
  let oauthScopes: string[] | undefined;
  try {
    const response = await ghRead(['api', 'user', '--hostname', host, '--include'], authenticated);
    const boundary = /\r?\n\r?\n/.exec(response.stdout);
    if (!boundary || !/^HTTP\/\S+ 200\b/.test(response.stdout)) throw new Error('Invalid account response.');
    const headers = response.stdout.slice(0, boundary.index);
    const scopes = /^x-oauth-scopes:[ \t]*(.*)$/im.exec(headers)?.[1];
    oauthScopes = scopes?.split(',').map((scope) => scope.trim());
    profile = accountSchema.parse(json(response.stdout.slice(boundary.index + boundary[0].length)));
  } catch {
    options.signal?.throwIfAborted();
    throw new Error('Could not read the authenticated GitHub account. ' + authHint);
  }
  function requirePrivateRepositoryAccess() {
    if (!oauthScopes?.includes('repo'))
      throw new Error(
        'Publication needs a GitHub CLI login reporting the repo scope. Run gh auth login --hostname github.com or gh auth refresh --hostname github.com -s repo.'
      );
  }
  const account = Object.freeze({
    id: profile.id,
    login: profile.login,
    name: safeAccountName(profile.name, profile.login),
    email:
      profile.email && /^[^\s<>@]+@[^\s<>@]+$/.test(profile.email) && plain.test(profile.email)
        ? profile.email
        : profile.id + '+' + profile.login + '@users.noreply.github.com',
  });
  const gitEnv = gitEnvironment(env);
  const push: Push =
    options.push ??
    (async ({ cwd, commit, repo }, signal) => {
      const credentials = Buffer.from('x-access-token:' + token).toString('base64');
      const result = await settlePublicationMutation(
        'git',
        [
          '-c',
          'http.followRedirects=false',
          '-c',
          'http.lowSpeedLimit=1',
          '-c',
          'http.lowSpeedTime=120',
          'push',
          '--force-with-lease=' + branch + ':',
          '--',
          repo + '.git',
          commit + ':' + branch,
        ],
        {
          cwd,
          ...(signal && { interruption: { signal, graceMs: 30_000 } }),
          // Keep the authorization header out of command arguments, the repository and captured errors.
          env: {
            ...gitEnv,
            https_proxy: env.https_proxy,
            HTTPS_PROXY: env.HTTPS_PROXY,
            all_proxy: env.all_proxy,
            ALL_PROXY: env.ALL_PROXY,
            no_proxy: env.no_proxy,
            NO_PROXY: env.NO_PROXY,
            GIT_SSL_CAINFO: env.GIT_SSL_CAINFO ?? env.SSL_CERT_FILE ?? env.CURL_CA_BUNDLE,
            GIT_SSL_CAPATH: env.GIT_SSL_CAPATH ?? env.SSL_CERT_DIR,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.extraHeader',
            GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + credentials,
          },
        }
      );
      if (!result.ok) throw new Error('Could not confirm the publication push.');
    });

  const effectiveSignal = (signal?: AbortSignal) =>
    signal && options.signal && signal !== options.signal
      ? AbortSignal.any([signal, options.signal])
      : (signal ?? options.signal);

  const checkFileSizes = (files: readonly Pick<PublicationPackageFile, 'path' | 'byteLength'>[]): void => {
    const oversized = files.find(({ byteLength }) => byteLength > maxGitHubBlobBytes);
    if (oversized) throw new Error('GitHub cannot accept a file larger than 100 MiB: ' + oversized.path);
  };
  const reserveGit = (parent: string) => mkdtemp(join(resolve(parent), 'publication-git-'));
  // Once the create request is dispatched, settle the result so a cancellation cannot hide a remote repository.
  const gh = (args: string[], ghEnv: NodeJS.ProcessEnv) =>
    settlePublicationMutation('gh', args, { env: ghEnv, timeout: 30_000 });

  function matchesReceipt(
    remote: z.infer<typeof repositoryIdentity>,
    receipt: Pick<PushedPublication, 'repo' | 'githubRepositoryId'>,
    requirePrivate: boolean
  ) {
    return (
      remote.id === receipt.githubRepositoryId &&
      remote.owner.id === profile.id &&
      remote.html_url.toLowerCase() === receipt.repo.toLowerCase() &&
      (!requirePrivate || remote.private)
    );
  }

  async function ensureTopics(
    { repo, githubRepositoryId }: Pick<PushedPublication, 'repo' | 'githubRepositoryId'>,
    requested: readonly string[],
    mode: 'initialize' | 'confirm',
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const details = await ghRead(['api', 'repositories/' + githubRepositoryId, '--hostname', host], authenticated);
    const remote = topicDetails.parse(json(details.stdout));
    if (!matchesReceipt(remote, { repo, githubRepositoryId }, mode === 'initialize'))
      throw new PublicationTopicConflict('identity');
    const missing = requested.filter((topic) => !remote.topics.includes(topic));
    if (!missing.length) return;
    if (remote.topics.length + missing.length > 20) throw new PublicationTopicConflict('capacity', missing);
    // GitHub replaces the whole set without a version precondition. Only initialize the
    // newly created private repository. Recovery observes owner-managed topics read-only.
    if (mode === 'confirm' || remote.topics.length) throw new PublicationTopicConflict('missing', missing);
    signal.throwIfAborted();
    const response = await gh(
      [
        'api',
        'graphql',
        '--hostname',
        host,
        '-f',
        'query=mutation($id:ID!){updateTopics(input:{repositoryId:$id,topicNames:' +
          JSON.stringify(publicationTopics.parse(requested)) +
          '}){invalidTopicNames repository{id}}}',
        '-f',
        'id=' + remote.node_id,
      ],
      authenticated
    );
    const recorded = z
      .object({
        data: z.object({
          updateTopics: z.object({
            invalidTopicNames: z.array(z.string()).nullable(),
            repository: z.object({ id: z.string() }),
          }),
        }),
      })
      .safeParse(json(response.stdout));
    if (
      !response.ok ||
      !recorded.success ||
      recorded.data.data.updateTopics.repository.id !== remote.node_id ||
      recorded.data.data.updateTopics.invalidTopicNames?.length
    )
      throw new Error('GitHub did not confirm the publication topics.');
  }
  return {
    account,
    confirmTopics: (receipt, topics, signal) => ensureTopics(receipt, topics, 'confirm', signal),
    async confirmPushed({ repo, commit, githubRepositoryId }) {
      const parsed = githubPublicationRepoSchema.safeParse(repo);
      if (!parsed.success) return false;
      const name = repo.slice(('https://' + host + '/').length);
      const details = await ghRead(['api', 'repos/' + name, '--hostname', host], authenticated).catch(() => null);
      const remote = z
        .object({
          id: githubPublicationRepositoryIdSchema,
          owner: z.object({ id: githubPublicationRepositoryIdSchema }),
          html_url: githubPublicationRepoSchema,
        })
        .safeParse(json(details?.stdout ?? ''));
      if (
        !remote.success ||
        remote.data.id !== githubRepositoryId ||
        remote.data.owner.id !== profile.id ||
        remote.data.html_url.toLowerCase() !== repo.toLowerCase()
      )
        return false;
      const head = await ghRead(
        ['api', 'repos/' + name + '/git/ref/heads/main', '--hostname', host],
        authenticated
      ).catch(() => null);
      const observed = z
        .object({
          ref: z.literal(branch),
          object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
        })
        .safeParse(json(head?.stdout ?? ''));
      if (!observed.success) return false;
      const tip = observed.data.object.sha;
      if (tip === commit) return true;
      const comparison = await ghRead(
        [
          'api',
          'repos/' + name + '/compare/' + commit + '...' + tip,
          '--hostname',
          host,
          '--jq',
          '{status, merge_base_commit: (.merge_base_commit | {sha})}',
        ],
        authenticated
      ).catch(() => null);
      const ancestry = z
        .object({ status: z.literal('ahead'), merge_base_commit: z.object({ sha: z.literal(commit) }) })
        .safeParse(json(comparison?.stdout ?? ''));
      return ancestry.success;
    },
    async checkPrerequisites(parent, files, callSignal) {
      const signal = effectiveSignal(callSignal);
      signal?.throwIfAborted();
      requirePrivateRepositoryAccess();
      checkFileSizes(files);
      const cwd = await reserveGit(parent);
      try {
        await requirePublicationGit(cwd, gitEnv, signal);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    async publish(recoveryParent, checked, suggestedSlug, prompt, createCheck) {
      const signal = effectiveSignal(createCheck?.signal);
      signal?.throwIfAborted();
      requirePrivateRepositoryAccess();
      const checkMetadata = publicationMetadataCheck(checked);
      if (createCheck?.about) {
        checkMetadata(createCheck.about.description);
        createCheck.about.topics.forEach(checkMetadata);
      }
      checkMetadata(account.name);
      checkMetadata(account.email);
      assertPublicationPaths(checked.files);
      checkFileSizes(checked.files);
      const cwd = await reserveGit(recoveryParent);
      let retainCommit = false;
      try {
        await requirePublicationGit(cwd, gitEnv, signal);
        let prepared: Awaited<ReturnType<typeof publicationCommit>>;
        let packFits: boolean;
        try {
          prepared = await publicationCommit(cwd, gitEnv, checked, account, signal);
          packFits = await publicationPackFits(cwd, gitEnv, prepared.commit, signal);
        } catch {
          signal?.throwIfAborted();
          throw new Error(
            'Could not make one Git commit from the checked package. Verify the package files and Git installation.'
          );
        }
        const { commit, headers } = prepared;
        checkMetadata(headers);
        if (!packFits) throw new Error('The compressed publication exceeds GitHub’s 2 GiB limit for one push.');
        await syncGitTree(cwd, signal);
        signal?.throwIfAborted();
        await syncDirectory(dirname(cwd));

        let initialValue = publicationSlugSuggestion(
          suggestedSlug,
          publicationRepositoryPrefix(profile.login),
          checkMetadata
        );
        let taken = false;
        while (true) {
          signal?.throwIfAborted();
          const answer = await prompt({ initialValue, taken, ...(signal && { signal }) });
          signal?.throwIfAborted();
          if (answer === null) return null;
          const error = publicationSlugError(answer);
          if (error) throw new Error(error);
          const slug = answer.trim();
          checkMetadata(slug);
          const repo = publicationRepositoryPrefix(profile.login) + slug;
          checkMetadata(repo);
          const history = await createCheck?.validate(repo);
          signal?.throwIfAborted();
          if (history !== undefined) await publishImmutable(cwd, 'publication-history.json', Buffer.from(history));
          const intent = 'publication-intent.json';
          await publishImmutable(
            cwd,
            intent,
            Buffer.from(
              JSON.stringify({
                repo,
                commit,
                visibilityAtCreation: 'private',
              }) + '\n'
            )
          );
          await createCheck?.checkCurrent?.();
          signal?.throwIfAborted();
          retainCommit = true;
          const created = await createPrivateRepository(
            gh,
            authenticated,
            profile.id,
            slug,
            repo,
            createCheck?.about?.description
          );
          if (created.kind === 'taken') {
            retainCommit = false;
            await rm(join(cwd, intent));
            if (history !== undefined) await rm(join(cwd, 'publication-history.json'));
            initialValue = slug;
            taken = true;
            continue;
          }
          if (created.kind === 'rejected') {
            retainCommit = false;
            throw new Error('GitHub rejected the private repository request (HTTP ' + created.status + ').');
          }
          if (created.kind === 'uncertain') {
            throw new Error(
              'Could not confirm private GitHub repository creation. Check ' +
                repo +
                '. Git commit ' +
                commit +
                ' is available for recovery at ' +
                cwd +
                '.'
            );
          }
          const confirmed = {
            repo,
            createdAt: created.createdAt,
            commit,
            visibilityAtCreation: 'private' as const,
            githubRepositoryId: created.githubRepositoryId,
          };
          const receiptBytes = Buffer.from(JSON.stringify(confirmed) + '\n');
          try {
            await publishImmutable(cwd, 'publication-created.json', receiptBytes);
          } catch {
            throw new Error(
              'The private GitHub repository was created. The creation receipt could not be saved and the push was not started. Check ' +
                repo +
                '. Git commit ' +
                commit +
                ' is available for recovery at ' +
                cwd +
                '.'
            );
          }
          const repositoryPath = 'repositories/' + confirmed.githubRepositoryId;
          async function privateDestination() {
            const destination = await gh(['api', repositoryPath, '--hostname', host], authenticated).catch(() => null);
            const identity = repositoryIdentity.safeParse(json(destination?.stdout ?? ''));
            return destination?.ok && identity.success && matchesReceipt(identity.data, confirmed, true);
          }
          // A failed lookup skips the optional settings change. An ID-addressed write
          // also keeps a replacement repository at the same slug outside this operation.
          // A confirmed create can still settle with a push after Ctrl-C.
          const actions = (await privateDestination())
            ? await gh(
                [
                  'api',
                  repositoryPath + '/actions/permissions',
                  '--hostname',
                  host,
                  '--method',
                  'PUT',
                  '-F',
                  'enabled=false',
                ],
                authenticated
              ).catch(() => null)
            : null;
          const actionsWarning = actions?.ok
            ? undefined
            : 'GitHub did not confirm that Actions were disabled for ' + repo + '. Check the repository settings.';
          if (actionsWarning) await createCheck?.warn?.(actionsWarning).catch(() => {});
          // Initialize topics before handing the repository to its owner. Later checks only read the topic set.
          let topicFailure: Error | undefined;
          if (createCheck?.about) {
            try {
              await ensureTopics(confirmed, createCheck.about.topics, 'initialize', signal ?? createCheck.signal);
            } catch (error) {
              if (error instanceof PublicationTopicConflict && error.reason === 'identity')
                throw new Error(
                  'The newly created repository no longer matches the private creation receipt. The push was not started. Reconcile ' +
                    repo +
                    ' with the receipt in ' +
                    cwd +
                    '.'
                );
              topicFailure =
                error instanceof Error ? error : new Error('GitHub did not confirm the publication topics.');
            }
          }
          // Git pushes address the repository by name. Confirm the private destination after any
          // metadata operation, even when topics were not requested or their update failed.
          // This bounded read settles with creation if Ctrl-C arrived during the remote write.
          if (!(await privateDestination()))
            throw new Error(
              'Could not confirm the private GitHub destination. The push was not started. Reconcile ' +
                repo +
                ' with the creation receipt in ' +
                cwd +
                '.'
            );
          try {
            await push({ cwd, commit, repo }, signal);
          } catch {
            throw new Error(
              'The private GitHub repository was created. The push could not be confirmed. Check ' +
                repo +
                '. Git commit ' +
                commit +
                ' is available for recovery at ' +
                cwd +
                '.'
            );
          }
          const receipt: PushedPublication = {
            ...confirmed,
            recoveryPath: cwd,
            ...(topicFailure && { topicFailure }),
            ...(actionsWarning && { actionsWarning }),
            acknowledgeRecorded: () => retirePublicationJournal(cwd),
          };
          try {
            await publishImmutable(cwd, 'publication-receipt.json', receiptBytes);
          } catch {
            receipt.recoveryWarning =
              'Could not save the confirmed push receipt. Recovery intent remains at ' + cwd + '.';
          }
          return receipt;
        }
      } finally {
        if (!retainCommit) await rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

async function createPrivateRepository(
  gh: (args: string[], env: NodeJS.ProcessEnv) => Promise<{ stdout: string; ok: boolean }>,
  env: NodeJS.ProcessEnv,
  accountId: number,
  slug: string,
  repo: string,
  description?: string
): Promise<
  | { kind: 'created'; createdAt: string; githubRepositoryId: number }
  | { kind: 'taken' }
  | { kind: 'uncertain' }
  | { kind: 'rejected'; status: string }
> {
  const args = [
    'api',
    'user/repos',
    '--hostname',
    host,
    '--method',
    'POST',
    '--include',
    '--raw-field',
    'name=' + slug,
    ...(description ? ['--raw-field', 'description=' + description] : []),
    '--field',
    'private=true',
    '--field',
    'auto_init=false',
  ];
  const response = await gh(args, env).catch(() => ({ stdout: '', ok: false }));
  const { stdout } = response;
  const boundary = /\r?\n\r?\n/.exec(stdout);
  const status = /^HTTP\/\S+ (\d{3})\b/.exec(stdout)?.[1];
  const payload = boundary ? json(stdout.slice(boundary.index + boundary[0].length)) : null;
  if (status === '422') {
    const conflict = conflictSchema.safeParse(payload);
    if (
      conflict.success &&
      conflict.data.errors.some(
        ({ resource, field, code, message }) =>
          resource === 'Repository' &&
          field === 'name' &&
          code === 'custom' &&
          /^name already exists on this account\.?$/i.test(message)
      )
    )
      return { kind: 'taken' };
  }
  const created = repositorySchema.safeParse(payload);
  if (
    response.ok &&
    status === '201' &&
    created.success &&
    created.data.html_url === repo &&
    created.data.owner.id === accountId
  )
    return { kind: 'created', createdAt: created.data.created_at, githubRepositoryId: created.data.id };
  if (status?.startsWith('4') && status !== '408') return { kind: 'rejected', status };
  return { kind: 'uncertain' };
}
