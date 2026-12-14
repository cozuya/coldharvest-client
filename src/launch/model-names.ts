/**
 * How the website names a solver model (coldharvest packages/accounts/src/model-names.ts, `modelDisplay`): the models
 * policy names no display names, so they are derived from the id, and the end card uses the site's words.
 * - `claude-<family>-<major>[-<minor>]` is "<Family> <major>.<minor>"; Mythos is named Fable (the owner's
 *   frontier-models policy), so `claude-mythos-5-2` is "Fable 5.2", like `claude-fable-5-2`;
 * - `gpt-<version>-<name>` is "<Name> <version>" (`gpt-6.3-astra`: "Astra 6.3");
 * - any other id is its own name.
 */
export function modelDisplayName(id: string): string {
  const claude = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?$/.exec(id);
  if (claude) {
    const family = claude[1] === 'mythos' ? 'fable' : claude[1]!;
    return `${capitalized(family)} ${claude[3] === undefined ? claude[2]! : `${claude[2]}.${claude[3]}`}`;
  }
  const gpt = /^gpt-(\d+(?:\.\d+)?)-([a-z]+)$/.exec(id);
  if (gpt) return `${capitalized(gpt[2]!)} ${gpt[1]}`;
  return id;
}
const capitalized = (word: string) => word[0]!.toUpperCase() + word.slice(1);
