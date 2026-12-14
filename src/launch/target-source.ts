// go-v2.14 (#93): where `go` looks for targets. #157: every GO start asks for the seed inventory, and the service pins
// on every scout task what that scout ranks (an older service, or an earlier explicit search, may pin a search). The pinned source is read
// here for display only: the service decides the menu and the fallback, and the model reads the context itself.
import { scoutRetrievalCeiling, targetSourceSchema } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';

export { targetSourceSchema };
export type TargetSource = z.infer<typeof targetSourceSchema>;
// Read loosely: a field this client does not know never stops a task, it only goes unexplained.
const pinnedSchema = z.object({
  targetSource: z
    .discriminatedUnion('mode', [
      z.object({ mode: z.literal('inventory'), menu: z.object({ entries: z.array(z.unknown()) }) }),
      z.object({ mode: z.literal('internet'), requested: z.string(), fallback: z.string().nullable() }),
    ])
    .optional(),
});
export type ScoutSource =
  | { readonly mode: 'inventory'; readonly entries: number }
  | { readonly mode: 'internet'; readonly requested: string; readonly fallback: string | null };

/** What a scout task's context pins about its source, or null for a scout of an earlier revision. */
export function scoutSource(context: unknown): ScoutSource | null {
  const parsed = pinnedSchema.safeParse(context);
  const source = parsed.success ? parsed.data.targetSource : undefined;
  if (!source) return null;
  return source.mode === 'inventory'
    ? { mode: 'inventory', entries: source.menu.entries.length }
    : { mode: 'internet', requested: source.requested, fallback: source.fallback };
}

/**
 * The parts a menu scout may pick, as the service binds its delivery (`inventoryPartIds`), or undefined for a scout
 * that searches. The output is checked against them here before it is delivered, as the service checks it.
 */
export function menuPartIds(context: unknown): string[] | undefined {
  const parsed = z
    .object({
      targetSource: z.object({
        mode: z.literal('inventory'),
        menu: z.object({ entries: z.array(z.object({ partId: z.string() })) }),
      }),
    })
    .safeParse(context);
  return parsed.success ? parsed.data.targetSource.menu.entries.map((entry) => entry.partId) : undefined;
}

/**
 * go-v2.27 (S1): each menu entry's significance as the service binds a ranked scout's delivery
 * (`inventorySignificance`), in `inventoryPartIds` order: the entry's `content.signals.significance`, one lower (never
 * below 1) when its signals were defaulted. Undefined unless every entry carries one.
 */
export function menuSignificance(context: unknown): number[] | undefined {
  const parsed = z
    .object({
      targetSource: z.object({
        mode: z.literal('inventory'),
        menu: z.object({
          entries: z.array(
            z.object({
              content: z.object({ signals: z.object({ significance: z.number().int().min(1).max(5) }) }),
              defaultedSignals: z.literal(true).optional(),
            })
          ),
        }),
      }),
    })
    .safeParse(context);
  return parsed.success
    ? parsed.data.targetSource.menu.entries.map((entry) =>
        Math.max(1, entry.content.signals.significance - (entry.defaultedSignals ? 1 : 0))
      )
    : undefined;
}

/** Client-go S (go-v2.25): the retrievals an inventory scout's task allows, or undefined when it states none. */
export function menuRetrievalAllowance(context: unknown): number | undefined {
  const parsed = z
    .object({
      targetSource: z.object({
        mode: z.literal('inventory'),
        retrievalAllowance: z.number().int().min(0).max(scoutRetrievalCeiling),
      }),
    })
    .safeParse(context);
  return parsed.success ? parsed.data.targetSource.retrievalAllowance : undefined;
}

const fallbackText: Record<string, string> = {
  menu_empty: 'no seed inventory problem is left for your selection',
  search_only_work_types: 'your selected work types have no seed inventory',
  mixed_work_types:
    'your selection also includes work types without seed inventory (select open problems alone to rank it)',
  inventory_unreadable: 'the seed inventory could not be read',
};
/** Why a scout that was asked to rank the inventory searches the internet instead, or null. */
export function fallbackLine(source: ScoutSource): string | null {
  if (source.mode !== 'internet' || source.requested !== 'inventory') return null;
  const why = (source.fallback && fallbackText[source.fallback]) ?? 'the service offered no inventory menu';
  return `Searching the internet instead of the seed inventory: ${why}.`;
}
