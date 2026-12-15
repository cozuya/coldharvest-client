/** The edition and entry come from the selected original source and target card. */
export interface CollectionEntry {
  number: string | null;
  collection: string;
  knownCollection: boolean;
  sourceTitle: string | null;
  title: string;
  label: string;
}

export interface CollectionCredit {
  collection: string;
  entry: string | null;
  label?: string;
  posers: string[];
  editors: string[];
}

const collectionTitle =
  /\b(?:notebook|permanent problems|problem collection|problem list|open problems|unsolved problems|conjecture list|egres open)\b/iu;
const namedCollection = /^(?:the\s+)?(?:Kourovka Notebook|Egres Open|Minc[’\x27]s (?:permanent )?problems)\b/iu;
const collectionDescription =
  /^(?:the\s+)?(?:(?:problem|conjecture) (?:list|collection)|collection of (?:open )?(?:problems|conjectures))\b/iu;
const labelledNumber = /\b(problem|question|conjecture|entry)\s*(?:no\.\s*|#\s*)?(\d+(?:\.\d+)*)\b/iu;

export function publicationCollectionEntry(title: string, sourceTitle: string | null, locator: string | null) {
  const knownCollection = collectionTitle.test(title) || collectionTitle.test(sourceTitle ?? '');
  const fromTitle = title.match(/^(.*?)\s+(\d+(?:\.\d+)+)\s*$/u);
  const numbered = locator?.match(labelledNumber) ?? title.match(labelledNumber);
  const number =
    locator?.match(labelledNumber)?.[2] ??
    locator?.match(/^(\d+(?:\.\d+)+)$/u)?.[1] ??
    title.match(labelledNumber)?.[2] ??
    (knownCollection ? fromTitle?.[2] : undefined);
  if (!number && !knownCollection) return;
  return {
    number: number ?? null,
    knownCollection,
    sourceTitle,
    title,
    label: numbered ? numbered[1]![0]!.toUpperCase() + numbered[1]!.slice(1).toLowerCase() : 'Problem',
    collection: sourceTitle || (knownCollection ? (fromTitle?.[1] ?? title) : 'the cited collection'),
  };
}

const part = String.raw`(?:[\p{Lu}\p{Lt}][\p{L}\p{M}’'\p{Pd}]*\.?|(?:[\p{Lu}]\.){2,})`;
const printedPerson = new RegExp('^' + part + '(?: (?:de |von |van |del |der |da )?' + part + ')+$', 'u');

function people(text: string) {
  const names = text
    .trim()
    .replace(/(\p{L}{2})\.$/u, '$1')
    .split(/\s*(?:,\s*(?:and\s+)?|;|\s+and\s+|\s*&\s*)\s*/iu);
  return names.length && names.every((name) => printedPerson.test(name)) ? names : [];
}

// Unlabelled integers in a PDF are often page numbers or wrapped mathematical prose.
const entryStart =
  /^\s*(?:[(*∗★•†‡#✓]+\s*)?(?:(?:problem|question|conjecture|entry)\s*(?:no\.\s*|#\s*)?(\d+(?:\.\d+)*)(?=[.)*∗★†‡\s:]|$)|(\d+(?:\.\d+)+)(?=[.*∗★†‡)\s:]|$)|(\d+)[.)](?=\s))[.*∗★†‡)\s:]*/iu;
const institution =
  /\b(?:university|institute|school|college|academy|society|faculty|department|press|publishers?|publishing|verlag|edition|copyright|volume|springer|elsevier|wiley)\b/iu;
const initialledName = /(?:^|\s)\p{Lu}\./u;
const continuationEnd = /(?:[,;&]|\band)$/iu;
const continuationStart = /^(?:and\b|&)/iu;
const headingText = (row: string) => row.replace(/^#{1,6} /u, '');

function frontMatterEditors(front: string) {
  const frontRows = front
    .split(/\r\n|[\r\n\f]/u)
    .map((row) => headingText(row.trim()))
    .slice(0, 60);
  const boundary = frontRows.findIndex(
    (row) => entryStart.test(row) || /^(?:contents|abstract|introduction|references)\b/iu.test(row)
  );
  const header = boundary < 0 ? frontRows : frontRows.slice(0, boundary);
  const editor = header.findIndex((row) => /^(?:edited by\b|editors?\s*:)/iu.test(row));
  let editorList = editor < 0 ? '' : header[editor]!.replace(/^(?:edited by\b|editors?\s*:)\s*/iu, '');
  if (editor >= 0) {
    const continuationRows = header.slice(editor + 1);
    for (const [at, next] of continuationRows.entries()) {
      if (!next) {
        const afterGap = continuationRows.slice(at + 1).find(Boolean) ?? '';
        if (editorList && !continuationEnd.test(editorList) && !continuationStart.test(afterGap)) break;
        continue;
      }
      if (institution.test(next) || /^(?:contents|preface|chapter|section|edited by|editors?\s*:)/iu.test(next)) break;
      const joined = !editorList || continuationEnd.test(editorList) || continuationStart.test(next);
      // Two plain capitalized words on a new line can be the city of publication.
      if (!joined && !(initialledName.test(next) && people(next).length)) break;
      editorList = editorList ? editorList + (joined ? ' ' : ', ') + next : next;
    }
  }
  return institution.test(editorList) ? [] : people(editorList);
}

export function printedCollectionCredit(
  entry: CollectionEntry,
  front: string,
  text: string,
  hasArticleByline: boolean,
  printedTitle: string | undefined,
  confirmedCollection = false
): CollectionCredit | undefined {
  const lines = text
    .split(/[\r\n\f]+/u)
    .map((row) => row.trim())
    .filter(Boolean);
  const headings = lines.map((row) => entryStart.exec(headingText(row)));
  const selectedHeadings = headings.filter((match) => match && (match[1] ?? match[2] ?? match[3]) === entry.number);
  const numberedList = selectedHeadings.length === 1 && headings.filter(Boolean).length > 1;
  const editors = frontMatterEditors(front);
  // A question number or the phrase "open problems" can belong to a journal article.
  const collection =
    confirmedCollection ||
    namedCollection.test(entry.sourceTitle ?? '') ||
    namedCollection.test(printedTitle ?? '') ||
    (!hasArticleByline &&
      (collectionDescription.test(printedTitle ?? '') ||
        collectionDescription.test(entry.sourceTitle ?? '') ||
        (numberedList &&
          (namedCollection.test(entry.collection) ||
            (editors.length > 0 && /\b(?:problems|conjectures)$/iu.test(entry.sourceTitle ?? ''))))));
  if (!collection) return;
  return { collection: entry.collection, entry: entry.number, label: entry.label, posers: [], editors };
}

export function collectionEditorCredit(credit?: CollectionCredit) {
  return credit?.editors.length ? 'Collection edited by ' + credit.editors.join(' and ') + '.' : '';
}

export function collectionCreditLine(credit: CollectionCredit) {
  return (
    (credit.label ?? 'Problem') +
    (credit.entry ? ' ' + credit.entry : '') +
    ' in ' +
    credit.collection +
    '.' +
    (credit.editors.length ? ' ' + collectionEditorCredit(credit) : '')
  );
}
