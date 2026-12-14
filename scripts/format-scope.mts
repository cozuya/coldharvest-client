// Development formatting only. The package commands and both Stop hooks share this selector.
// Adapted from one-time-research-original c0bf3d31 scripts/format-scope.mts; see docs/formatting.md.
// No formatter dependency is loaded until Git identifies an eligible regular source file.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.json',
  '.jsonc',
  '.css',
  '.html',
  '.graphql',
  '.gql',
]);
const GIT_SELECTION =
  /^(?:GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|PREFIX))$/i;

// The client's development checkout identifies itself affirmatively. Installed client packages,
// participant research workspaces and unrelated repositories do not carry this combination.
export const DEVELOPMENT_PACKAGE_NAME = 'coldharvest';
const DEVELOPMENT_MARKERS = ['biome.json', 'scripts/format-on-agent-stop.mts'];

export function formatterGitEnvironment(inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries({ ...inherited, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }).filter(
      ([key]) => !GIT_SELECTION.test(key)
    )
  );
}

function git(
  root: string,
  args: readonly string[],
  { input, env = formatterGitEnvironment() }: { input?: string; env?: NodeJS.ProcessEnv } = {}
) {
  const result = spawnSync('git', ['-C', root, ...args], {
    env,
    ...(input === undefined ? {} : { input }),
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.signal || result.status !== 0) {
    throw new Error(
      `Git formatter discovery failed (${result.error?.message || result.signal || result.stderr?.trim() || result.status}).`
    );
  }
  return result.stdout;
}

// True only for a ColdHarvest client development checkout: the root package is the client and
// pins the development formatter, and the committed formatter configuration/hook script exist
// as regular files. Unreadable or malformed state is not a development checkout.
export function isDevelopmentCheckout(root: string): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8').replace(/^\uFEFF/, '')) as {
      readonly name?: unknown;
      readonly devDependencies?: { readonly '@biomejs/biome'?: unknown } | null;
    } | null;
    if (manifest?.name !== DEVELOPMENT_PACKAGE_NAME) return false;
    if (typeof manifest.devDependencies?.['@biomejs/biome'] !== 'string') return false;
    return DEVELOPMENT_MARKERS.every((marker) => fs.lstatSync(path.join(root, marker)).isFile());
  } catch {
    return false;
  }
}

export function formatterRoot(
  cwd: string = process.cwd(),
  { developmentOnly = false }: { developmentOnly?: boolean } = {}
): string | null {
  let marker = fs.realpathSync(cwd);
  while (!fs.existsSync(path.join(marker, '.git'))) {
    const parent = path.dirname(marker);
    if (parent === marker) return null; // Includes installed packages and other .git-free directories.
    marker = parent;
  }
  // A trusted development hook must not format another repository or a participant workspace.
  // Require the affirmative client development identity before Git discovery or formatter prerequisites.
  if (developmentOnly && !isDevelopmentCheckout(marker)) return null;
  const root = fs.realpathSync(git(marker, ['rev-parse', '--show-toplevel']).trimEnd());
  const normalize = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (normalize(root) !== normalize(marker))
    throw new Error('Git resolves a different checkout than the hook cwd; refusing to format.');
  return root;
}

// Deliberately supports the small scope grammar used by biome.json: literal files, tree/**,
// and !!literal force exclusions. Reject new glob syntax instead of guessing at Biome semantics.
export interface FormatScopeRule {
  readonly name: string;
  readonly exclude: boolean;
  readonly recursive: boolean;
}

export function scopeRules(root: string): FormatScopeRule[] {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'biome.json'), 'utf8')) as {
    readonly files?: { readonly includes?: unknown } | null;
  };
  const includes = config.files?.includes;
  if (!Array.isArray(includes) || !includes.length)
    throw new Error('biome.json must define an explicit files.includes scope.');
  return includes.map((rule: unknown) => {
    if (typeof rule !== 'string') throw new Error('Invalid formatter scope entry.');
    const exclude = rule.startsWith('!!');
    const recursive = rule.endsWith('/**');
    const name = rule.slice(exclude ? 2 : 0, recursive ? -3 : undefined);
    if (
      !name ||
      /[*!?\[\]{}\\]/.test(name) ||
      name.startsWith('/') ||
      name.split('/').some((p) => p === '.' || p === '..')
    ) {
      throw new Error(`Unsupported formatter scope pattern: ${rule}`);
    }
    return { name, exclude, recursive };
  });
}

export function isFormatPath(file: string, rules: readonly FormatScopeRule[]): boolean {
  if (
    !EXTENSIONS.has(path.posix.extname(file)) ||
    file.startsWith('/') ||
    file.includes('\\') ||
    file.split('/').some((p) => !p || p === '.' || p === '..')
  )
    return false;
  const matches = (r: FormatScopeRule) =>
    file === r.name || ((r.recursive || r.exclude) && file.startsWith(`${r.name}/`));
  return rules.some((r) => !r.exclude && matches(r)) && !rules.some((r) => r.exclude && matches(r));
}

function scopePathspecs(rules: readonly FormatScopeRule[]) {
  return rules.map((rule) => `:(top,literal${rule.exclude ? ',exclude' : ''})${rule.name}`);
}

export function changedPaths(root: string, rules: readonly FormatScopeRule[] = scopeRules(root)): string[] {
  const records = git(root, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--',
    ...scopePathspecs(rules),
  ]).split('\0');
  const files: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const status = record.slice(0, 2);
    files.push(record.slice(3));
    if (/[RC]/.test(status)) i++; // -z emits destination then original name for renames/copies.
  }
  return files;
}

function regularSource(root: string, file: string) {
  let current = root;
  const parts = file.split('/');
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR')
        return false;
      throw error;
    }
    if (stat.isSymbolicLink()) return false;
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return false;
  }
  return true;
}

export function formatFiles(root: string, { changed = false }: { changed?: boolean } = {}): string[] {
  const rules = scopeRules(root);
  const candidates = changed
    ? changedPaths(root, rules)
    : git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...scopePathspecs(rules)]).split(
        '\0'
      );
  let files = [...new Set(candidates)].filter((file) => isFormatPath(file, rules) && regularSource(root, file)).sort();
  if (!files.length) return [];
  // --no-index also respects ignores for tracked files. Never pass a Git-ignored file to Biome.
  const ignore = spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '-z', '--stdin'], {
    env: formatterGitEnvironment(),
    input: `${files.join('\0')}\0`,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (ignore.error || ignore.signal || ![0, 1].includes(ignore.status ?? -1))
    throw new Error('Cannot inspect Git formatter exclusions.');
  const ignored = new Set(ignore.stdout.split('\0'));
  files = files.filter((file) => !ignored.has(file));
  if (!files.length) return [];
  // -text is an additional byte-preservation veto, including future protected paths inside a source tree.
  const attrs = git(root, ['check-attr', '-z', '--stdin', 'text'], { input: `${files.join('\0')}\0` }).split('\0');
  const preserved = new Set<string>();
  for (let i = 0; i + 2 < attrs.length; i += 3) {
    const file = attrs[i];
    if (file !== undefined && attrs[i + 2] === 'unset') preserved.add(file);
  }
  return files.filter((file) => !preserved.has(file));
}
