// The server's registries (work types, fields, providers), read for `setup` and for `go` overrides. The
// client keeps no list of its own: what can be selected is what the service says is active.
import {
  subfieldDiscipline,
  jsonArtifactRefSchema,
  parseResearchArtifact,
  registryFieldSchema,
  registryProviderSchema,
  registryWorkTypeSchema,
  transportBytesDigest,
  transportLimits,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import { LaunchServiceError, type LaunchResponse, type LaunchService } from './service.ts';

export type RegistryWorkType = z.infer<typeof registryWorkTypeSchema>;
export type RegistryField = z.infer<typeof registryFieldSchema>;
export type RegistryProvider = z.infer<typeof registryProviderSchema>;
export interface Registries {
  workTypes: RegistryWorkType[];
  fields: RegistryField[];
  providers: RegistryProvider[];
}
type Ref = z.infer<typeof jsonArtifactRefSchema>;

/** One registry record: fetched in bounded pieces, held to its reference's digest, parsed against its schema. */
async function record<T extends { key: string }>(
  service: LaunchService,
  receipt: string,
  entry: { key: string; record: Ref },
  schema: z.ZodType<T>,
  signal: AbortSignal
): Promise<T> {
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < entry.record.byteLength; ) {
    const bytes = Math.min(transportLimits.chunkBytes, entry.record.byteLength - offset);
    const part = await service.getContent(
      { params: { artifactId: entry.record.id }, query: { offset: String(offset), bytes: String(bytes) } },
      receipt,
      signal
    );
    if (part.byteLength !== bytes) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
    parts.push(part);
    offset += bytes;
  }
  const content = Buffer.concat(parts);
  if ((await transportBytesDigest(content)) !== entry.record.sha256)
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
  let value: T;
  try {
    value = await parseResearchArtifact(entry.record, schema, content);
  } catch {
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
  }
  // A record under another key than its entry's is not that entry's record.
  if (value.key !== entry.key) throw new LaunchServiceError('INVALID_RESPONSE', null, 'registries');
  return value;
}

const RECORD_CONCURRENCY = 8;
/** Every page of the registries. The service bounds a page; the pages are bounded here. */
export async function readRegistries(
  service: LaunchService,
  held: string | null,
  signal: AbortSignal
): Promise<Registries> {
  // Without a session there is nothing to read with: the same refusal the service's own calls give.
  if (held === null) throw new LaunchServiceError('AUTH_REQUIRED');
  const receipt = held;
  const registries: Registries = { workTypes: [], fields: [], providers: [] };
  // The records of a page are fetched a few at a time and kept in the page's order.
  const records = async <T extends { key: string }>(
    entries: readonly Parameters<typeof record>[2][],
    schema: z.ZodType<T>
  ): Promise<T[]> => {
    const found: T[] = new Array(entries.length);
    let next = 0,
      failed = false;
    await Promise.all(
      Array.from({ length: Math.min(RECORD_CONCURRENCY, entries.length) }, async () => {
        while (next < entries.length && !failed) {
          const index = next++;
          try {
            found[index] = await record(service, receipt, entries[index]!, schema, signal);
          } catch (error) {
            // The others finish the record they are fetching and take no new one.
            failed = true;
            throw error;
          }
        }
      })
    );
    return found;
  };
  let cursor: string | null = null;
  for (let page = 0; page < 400; page++) {
    const reply: LaunchResponse<'registries'> = await service.call(
      'registries',
      {},
      undefined,
      receipt,
      signal,
      cursor === null ? {} : { cursor }
    );
    registries.workTypes.push(...(await records(reply.workTypes, registryWorkTypeSchema)));
    registries.fields.push(...(await records(reply.fields, registryFieldSchema)));
    registries.providers.push(...(await records(reply.providers, registryProviderSchema)));
    if (reply.nextCursor === null) return registries;
    cursor = reply.nextCursor;
  }
  throw new LaunchServiceError('INVALID_RESPONSE', null, 'registries');
}

export interface Choice {
  value: string;
  label: string;
}
/** The answer that stands for every active field, the registry's later additions included. */
export const ALL_FIELDS = '*';
/** The most keys a stored selection of work types, or of named fields, may hold in the contract. */
export const selectionLimit = 100;
/**
 * Why an answer cannot be saved, as the sentence to show, or null. Asked before the remaining questions, so a
 * participant corrects the selection here and the settings request is never refused for its size. Every field
 * is one stored value however long the registry is, so an answer that includes it has no limit.
 */
export function selectionRefusal(
  kind: 'work type' | 'field',
  chosen: readonly string[],
  offered: readonly Choice[]
): string | null {
  if (!chosen.length || chosen.some((key) => !offered.some((choice) => choice.value === key)))
    return `Select at least one ${kind}.`;
  if (kind === 'field' && chosen.includes(ALL_FIELDS)) return null;
  if (chosen.length > selectionLimit)
    return kind === 'field'
      ? `Select at most ${selectionLimit} fields, or all fields.`
      : `Select at most ${selectionLimit} work types.`;
  return null;
}
const byLabel = (a: { label: string; key: string }, b: { label: string; key: string }) =>
  a.label.localeCompare(b.label) || a.key.localeCompare(b.key);

/** The work types a participant can select: the active ones, Open problem first (the owner's), then by label. */
export const workTypeChoices = (registries: Registries): Choice[] =>
  registries.workTypes
    .filter((type) => type.status === 'active')
    .sort((a, b) => Number(b.key === 'open_problem') - Number(a.key === 'open_problem') || byLabel(a, b))
    .map((type) => ({ value: type.key, label: type.label }));

/**
 * The fields a participant can select: every field first, then each active field, a subfield directly after
 * its parent and named with it. A field with several parents is listed once, under the first of them that is
 * active; a field whose parents are all retired is listed on its own.
 */
export function fieldChoices(registries: Registries): Choice[] {
  const active = registries.fields.filter((field) => field.status === 'active');
  if (!active.length) return [];
  const byId = new Map(active.map((field) => [field.id, field]));
  const parentOf = (field: RegistryField) => field.parentIds.map((id) => byId.get(id)).find((parent) => parent) ?? null;
  const children = new Map<string | null, RegistryField[]>();
  for (const field of active) {
    const parent = parentOf(field)?.id ?? null;
    children.set(parent, [...(children.get(parent) ?? []), field]);
  }
  const choices: Choice[] = [{ value: ALL_FIELDS, label: 'All fields, including new ones' }];
  const seen = new Set<string>();
  const walk = (parent: string | null, path: string[]) => {
    for (const field of (children.get(parent) ?? []).sort(byLabel)) {
      // A cycle among parents (the service refuses them) could not end this walk.
      if (seen.has(field.id)) continue;
      seen.add(field.id);
      choices.push({ value: field.key, label: [...path, field.label].join(' › ') });
      walk(field.id, [...path, field.label]);
    }
  };
  walk(null, []);
  // Whatever a cycle kept out of the walk is still selectable.
  for (const field of active.sort(byLabel))
    if (!seen.has(field.id)) choices.push({ value: field.key, label: field.label });
  return choices;
}

export interface StoredSelection {
  workTypes: readonly string[];
  fields: { selection: 'all_active' } | { selection: 'named'; keys: readonly string[] };
}
export type ScoutingOverride =
  | {
      ok: true;
      scouting: { workTypes: string[]; fields: string[]; subfields?: string[] };
      /** Stored entries that are no longer available, left out of the half the settings supplied. */
      dropped: { kind: 'work type' | 'field'; key: string }[];
    }
  | { ok: false; exit: 'usage' | 'setup'; message: string };
/**
 * The selection of one attempt started with `--work-type` or `--field` (#51). What is named must be active
 * in the registry: a key that is not is refused by name, and nothing starts. The half that is not named
 * comes from the stored settings, without entries that are no longer available; settings that scout every
 * field supply every active field. The contract's one-off selection names at most `selectionLimit` of each,
 * so settings that expand past it are refused with what to add. The stored settings are never changed.
 */
export function scoutingOverride(
  registries: Registries,
  stored: StoredSelection,
  named: { workTypes: readonly string[]; fields: readonly string[]; subfields?: readonly string[] }
): ScoutingOverride {
  const active = {
    'work type': workTypeChoices(registries).map((choice) => choice.value),
    field: fieldChoices(registries)
      .map((choice) => choice.value)
      .filter((key) => key !== ALL_FIELDS),
  };
  const option = { 'work type': '--work-type', field: '--field' } as const;
  const dropped: { kind: 'work type' | 'field'; key: string }[] = [];
  const half = (kind: 'work type' | 'field', given: readonly string[], kept: readonly string[] | null) => {
    if (given.length) {
      const unknown = given.filter((key) => !active[kind].includes(key));
      if (unknown.length)
        return {
          ok: false as const,
          exit: 'usage' as const,
          message: `Not an available ${kind}: ${unknown.join(', ')}. Nothing was started.`,
        };
      return [...new Set(given)];
    }
    // Every field, in the settings, is every field that is active now.
    const keys = kept === null ? active[kind] : kept.filter((key) => active[kind].includes(key));
    if (kept !== null) for (const key of kept) if (!active[kind].includes(key)) dropped.push({ kind, key });
    if (!keys.length)
      return {
        ok: false as const,
        exit: 'setup' as const,
        message: `No ${kind} of your settings is available any more. Name one with ${option[kind]}, or run setup.`,
      };
    if (keys.length > selectionLimit)
      return {
        ok: false as const,
        exit: 'usage' as const,
        message: `Your settings select ${keys.length} ${kind}s, and a one-off selection names at most ${selectionLimit}. Name the ${kind}s for this attempt with ${option[kind]}.`,
      };
    return [...keys];
  };
  const workTypes = half('work type', named.workTypes, stored.workTypes);
  if (!Array.isArray(workTypes)) return workTypes;
  // #189: a subfield names its discipline too (`mathematics.combinatorics` is in `mathematics`), which the service
  // then narrows to the subfields named; a discipline named with none of its subfields counts whole.
  const subfields = [...new Set(named.subfields ?? [])];
  const disciplines = [...new Set(subfields.map((key) => subfieldDiscipline(key)))];
  const unplaced = disciplines.filter((key) => !active.field.includes(key));
  if (unplaced.length)
    return {
      ok: false,
      exit: 'usage',
      message: `Not an available field for --subfield: ${subfields
        .filter((key) => unplaced.includes(subfieldDiscipline(key)))
        .join(', ')}. Nothing was started.`,
    };
  const fields = half(
    'field',
    [...new Set([...named.fields, ...disciplines])],
    stored.fields.selection === 'named' ? stored.fields.keys : null
  );
  if (!Array.isArray(fields)) return fields;
  // The fields named and those the subfields name are one list, which the contract caps.
  if (fields.length > selectionLimit)
    return {
      ok: false,
      exit: 'usage',
      message: `This selection names ${fields.length} fields with its subfields, and a one-off selection names at most ${selectionLimit}. Nothing was started.`,
    };
  return { ok: true, scouting: { workTypes, fields, ...(subfields.length && { subfields }) }, dropped };
}

/** The provider keys this client can run, and the access modes it has an adapter for. */
export const clientProviders = ['openai', 'anthropic'] as const;
export const clientModes = ['subscription', 'api_key'] as const;
export type ClientProvider = (typeof clientProviders)[number];
export type ClientMode = (typeof clientModes)[number];
const subscriptionNames: Record<ClientProvider, string> = { openai: 'Codex', anthropic: 'Claude Code' };
export const accessValue = (provider: string, mode: string) => `${provider}:${mode}`;
/**
 * The provider access a participant can select: each active provider with each of its access modes that this
 * client has an adapter for. A registry entry the client cannot run is not offered.
 */
export const accessChoices = (registries: Registries): (Choice & { provider: ClientProvider; mode: ClientMode })[] =>
  registries.providers
    .filter(
      (provider): provider is RegistryProvider & { key: ClientProvider } =>
        provider.status === 'active' && (clientProviders as readonly string[]).includes(provider.key)
    )
    .sort(byLabel)
    .flatMap((provider) =>
      clientModes
        .filter((mode) => provider.accessModes.includes(mode))
        .map((mode) => ({
          value: accessValue(provider.key, mode),
          label:
            mode === 'subscription'
              ? `${subscriptionNames[provider.key]} · ${provider.label} subscription`
              : `${provider.label} API key · billed per use`,
          provider: provider.key,
          mode,
        }))
    );
