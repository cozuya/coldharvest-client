import { auditVerificationSource } from './verification-snapshot.ts';

// FormalConjecturesUtil/Attributes/Basic.lean. Match entire entries, including the link in a proof label.
function metadata(entry: string) {
  if (/^category\s+(?:research\s+(?:open|solved)|textbook|test|API)$/u.test(entry)) return 'category';
  if (/^AMS(?:\s+\d+)+$/u.test(entry)) return 'AMS';
  if (/^question(?:\s+value)?$/u.test(entry)) return 'question';
  if (
    /^(?:conditional\s+)?formal_proof(?:\s+using\s+(?:lean4|formal_conjectures|other_system)\s+at\s+"(?:[^"\\]|\\.)*"(?:\s+assuming(?:\s+[\w.']+)+)?)?$/u.test(
      entry
    )
  )
    return 'formal_proof';
  return null;
}

// Only the copy of an upstream theorem file is edited. Its original remains the reference for drafting.
// Use the audit's offsets so comments and strings (including commas in URLs) never introduce delimiters.
export function withoutDeclarationLabels(bytes: Buffer) {
  const source = bytes.toString('utf8');
  const unchanged = { bytes, dropped: [] as string[] };
  if (!source.includes('@[') || !Buffer.from(source).equals(bytes)) return unchanged;
  const { code, quotedIdentifiers } = auditVerificationSource(bytes, true);
  if (quotedIdentifiers || code.length !== source.length) return unchanged;
  const dropped = new Set<string>();
  let result = '';
  let offset = 0;
  for (const group of code.matchAll(/^[ \t]*(?:@\[[^\[\]]*\]\s*)+/gmu)) {
    const after = code.slice(group.index + group[0].length);
    if (!/^(?:(?:public|private|protected|noncomputable)\s+)*(?:theorem|lemma)\s/u.test(after)) continue;
    for (const list of group[0].matchAll(/@\[([^\[\]]*)\]/gu)) {
      if (/[(){}⟨⟩]/u.test(list[1]!)) continue;
      const start = group.index + list.index;
      const end = start + list[0].length;
      const kept: string[] = [];
      const removed: string[] = [];
      let cursor = start + 2;
      for (const part of list[1]!.split(',')) {
        const entry = source.slice(cursor, cursor + part.length);
        const label = metadata(entry.trim());
        if (label) removed.push(label);
        else kept.push(entry);
        cursor += part.length + 1;
      }
      if (!removed.length) continue;
      for (const label of removed) dropped.add(label);
      // The immutable origin names the upstream file. Publish the edit alongside it in the checked source.
      result += source.slice(offset, start) + '/- ColdHarvest dropped ' + removed.join(', ') + ' metadata. -/';
      if (kept.length) result += ' @[' + kept.join(',').trim() + ']';
      offset = end;
    }
  }
  return dropped.size ? { bytes: Buffer.from(result + source.slice(offset)), dropped: [...dropped] } : unchanged;
}
