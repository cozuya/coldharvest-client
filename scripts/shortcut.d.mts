// Types for the dependency-free runtime helper scripts/shortcut.mjs (development typecheck only).
export interface ShortcutPaths {
  readonly binDir: string;
  readonly target: string;
  readonly pathValue?: string;
}

export interface ShortcutResult {
  readonly status: 'ready' | 'absent' | 'conflict' | 'shadowed' | 'not_on_path' | 'unavailable';
  readonly path?: string;
  readonly reason?: string;
  readonly command?: 'ch' | 'coldharvest';
}

export function firstCommand(name: string, pathValue?: string): Promise<string | null>;
export function ownsShortcut(shortcut: string, target: string): Promise<boolean>;
export function ensureShortcut(paths: ShortcutPaths): Promise<ShortcutResult>;
export function removeShortcut(paths: ShortcutPaths): Promise<boolean>;
export function shortcutStatus(paths: ShortcutPaths): Promise<ShortcutResult>;
export function describeShortcut(result: ShortcutResult, binDir: string): string;
export function shown(path: string): string;
export function inferredGlobalPaths(
  packageRoot: string,
  platform?: NodeJS.Platform
): { readonly binDir: string; readonly target: string } | null;
export function shortcutCommand(action: string | undefined): Promise<number>;
export function shortcutRecordFile(env?: Readonly<NodeJS.ProcessEnv>): string;
export function rememberShortcut(binDir: string, file?: string): Promise<void>;
export function firstRunShortcut(options?: {
  readonly paths?: { readonly binDir: string; readonly target: string } | null;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
}): Promise<string | null>;
