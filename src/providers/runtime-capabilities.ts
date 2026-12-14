import path from 'node:path';
import {
  canonicalTransportJson,
  runtimeCapabilitiesSchema,
  runtimeCapabilityHeading,
  runtimeCapabilityInput,
  type RuntimeCapabilities,
} from '@coldharvest/contracts/go-v1';
import { NativeProcess } from './process.ts';
import { publishImmutable } from '../persistence/atomic-file.ts';
import { readPrivate, validateRequest } from './storage.ts';
import { ProviderError, type AnyRequest } from './types.ts';
import { reliableProfile } from './profile-format.ts';

const separator = '\n\n';
export function usesRuntimeCapabilities(request: AnyRequest): boolean {
  const profile = request.task.profile;
  return (
    reliableProfile(profile) &&
    profile.role === 'solve' &&
    profile.model.mode === 'subscription' &&
    !!profile.computation
  );
}

function retainedRuntime(user: string): RuntimeCapabilities | undefined {
  const start = user.lastIndexOf(separator + runtimeCapabilityHeading);
  if (start === -1) return undefined;
  try {
    const value = runtimeCapabilitiesSchema.parse(
      JSON.parse(user.slice(start + separator.length + runtimeCapabilityHeading.length))
    );
    if (
      user.slice(start) !== separator + runtimeCapabilityInput(value) ||
      user.slice(0, start).includes(runtimeCapabilityHeading)
    )
      throw new Error('Ambiguous runtime component');
    return value;
  } catch {
    throw new ProviderError('unsupported_capability');
  }
}

/** Restore only the exact acknowledged user component; original system instructions and task context must match. */
export function restoreRuntimeUser<R extends AnyRequest>(request: R, input: string): R {
  if (!usesRuntimeCapabilities(request)) return request;
  try {
    const saved = JSON.parse(input);
    const runtime = typeof saved.user === 'string' ? retainedRuntime(saved.user) : undefined;
    if (
      canonicalTransportJson(saved) !== input ||
      saved.adapter !== (request.task.model.provider === 'openai' ? 'codex-app-server' : 'claude-print') ||
      saved.model !== request.task.model.modelId ||
      saved.effort !== request.task.model.effort ||
      canonicalTransportJson(saved.profile) !== canonicalTransportJson(request.task.profile) ||
      saved.system !== request.system ||
      saved.user !== request.user + (runtime ? separator + runtimeCapabilityInput(runtime) : '')
    )
      throw new Error('Acknowledged input differs');
    return validateRequest({ ...request, user: saved.user });
  } catch {
    throw new ProviderError('unsupported_capability');
  }
}

export async function probeRuntimeCapabilities(
  directory: string,
  source: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal
): Promise<RuntimeCapabilities> {
  const pythonCommands: RuntimeCapabilities['pythonCommands'] = [];
  // No shell, credentials, startup options, proxy settings or environment mutation. Relative PATH
  // entries cannot establish availability in the later fresh sandbox's different working directory.
  const env = {
    PATH: (source.PATH ?? '')
      .split(path.delimiter)
      .filter((item) => path.isAbsolute(item))
      .join(path.delimiter),
    LANG: 'C',
    LC_ALL: 'C',
  };
  for (const binary of ['python3', 'python'] as const) {
    signal.throwIfAborted();
    if (!env.PATH) continue;
    const child = new NativeProcess({
      binary,
      args: ['--version'],
      cwd: directory,
      env,
      signal,
      timeoutMs: 2000,
      maxBytes: 4096,
      keepStderr: true,
    });
    child.child.stdin.end();
    await child.done;
    signal.throwIfAborted();
    if (
      !child.failure &&
      child.exitCode === 0 &&
      /^Python \d+\.\d+(?:\.\d+)?[^\r\n]*$/.test((child.stdout + child.stderr).trim())
    )
      pythonCommands.push(binary);
  }
  return runtimeCapabilitiesSchema.parse({
    format: 'runtime-capabilities-v1',
    provenance: 'client_probe',
    observedAt: new Date().toISOString(),
    pythonCommands,
    preferredPython: pythonCommands.includes('python3')
      ? 'python3'
      : pythonCommands.includes('python')
        ? 'python'
        : null,
  });
}

/** Called under the execution preparation claim. An acknowledged input is never reprobed or rewritten. */
export async function prepareRuntimeCapabilities<R extends AnyRequest>(
  request: R,
  directory: string,
  env: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal
) {
  if (!usesRuntimeCapabilities(request)) return { request };
  if (request.task.acceptedInput) return { request, runtimeCapabilities: retainedRuntime(request.user) };
  let runtime: RuntimeCapabilities;
  try {
    runtime = runtimeCapabilitiesSchema.parse(
      JSON.parse(await readPrivate(directory, 'runtime-capabilities.json', 16384))
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    runtime = await probeRuntimeCapabilities(directory, env, signal);
    await publishImmutable(directory, 'runtime-capabilities.json', Buffer.from(canonicalTransportJson(runtime)));
  }
  if (request.user.includes(runtimeCapabilityHeading)) throw new ProviderError('unsupported_capability');
  return {
    request: validateRequest({ ...request, user: request.user + separator + runtimeCapabilityInput(runtime) }),
    runtimeCapabilities: runtime,
  };
}
