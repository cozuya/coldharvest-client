import { compactSolveLimits, selectedResearchPathSchema, transportPathKey } from '@coldharvest/contracts/go-v1';
import { ProviderError } from './types.ts';

type Captured = { readonly path: string; readonly root?: string | undefined; readonly byteLength: number };
const researchPath = (file: Captured, provider: string): string | null => {
  if (file.root !== 'research') return null;
  if (provider === 'anthropic') return file.path.startsWith('scratch/') ? file.path.slice(8) : null;
  return file.path;
};

/** Select exact retained research paths, never resolve or reread the live sandbox. */
export function selectCompactFiles<T extends Captured>(
  selected: readonly { path: string }[],
  provider: string,
  captured: readonly T[] | undefined
): T[] {
  if (!captured || !selected.length || selected.length > compactSolveLimits.files)
    throw new ProviderError('invalid_output');
  const seen = new Set<string>();
  return selected.map(({ path }) => {
    if (!selectedResearchPathSchema.safeParse(path).success) throw new ProviderError('invalid_output');
    const key = transportPathKey(path);
    if (seen.has(key)) throw new ProviderError('invalid_output');
    seen.add(key);
    const matches = captured.filter((file) => {
      const relative = researchPath(file, provider);
      return relative !== null && transportPathKey(relative) === key;
    });
    const file = matches[0];
    if (
      matches.length !== 1 ||
      !file ||
      researchPath(file, provider) !== path ||
      !Number.isSafeInteger(file.byteLength) ||
      file.byteLength < 0 ||
      file.byteLength > compactSolveLimits.fileBytes
    )
      throw new ProviderError('invalid_output');
    return file;
  });
}
