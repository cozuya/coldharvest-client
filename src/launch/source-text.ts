// Text copied from catalog sources, for the terminal (K2, CH-144). The rules are the website's (server 75642d7,
// `apps/web/app/lib/source-text.ts`), so a target reads the same on both.

// OEIS internal-format line types (https://oeis.org/eishelp1.html).
const oeisLines: Record<string, string> = {
  N: 'Name',
  C: 'Comments',
  D: 'References',
  H: 'Links',
  F: 'Formula',
  e: 'Example',
  p: 'Maple',
  t: 'Mathematica',
  o: 'Program',
  Y: 'Cross-references',
  K: 'Keywords',
  O: 'Offset',
  A: 'Author',
  E: 'Extensions',
  S: 'Terms',
  T: 'Terms',
  U: 'Terms',
};

// Program lines keep their code as written: author and TeX conventions apply to prose only.
const programLines = new Set(['o', 'p', 't']);
const oeisLine = /^%([A-Za-z]) A\d{6,7}(?: |$)/u;
const proseText = (text: string) =>
  text.replace(/(^|[\s(])_([\p{Lu}][\p{L}.'’ -]{0,60}?)_(?=[\s,.;)]|$)/gu, '$1$2').replace(/\\,/gu, ' ');
// Markdown code spans keep their code: an identifier such as `f(_Data_)` is not an author mark.
const prose = (line: string) =>
  line
    .split(/(`[^`]*`)/u)
    .map((part, index) => (index % 2 ? part : proseText(part)))
    .join('');

/**
 * Source text as a reader should see it: OEIS internal-format lines (`%F A386863 …`) become labelled lines, OEIS
 * author marks (`_R. J. Mathar_`) plain names, TeX thin spaces (`\,`) spaces, and CRLF line ends plain ones. The code
 * on OEIS program lines (`%o`, `%p`, `%t`) is left as it is.
 */
export function displaySourceText(text: string): string {
  let fenced = false;
  return text
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => {
      // A fenced Markdown code block is code, as written.
      if (/^\s*```/u.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) return line;
      const match = oeisLine.exec(line);
      const label = match && oeisLines[match[1]!];
      if (!match || !label) return prose(line);
      const body = line.slice(match[0].length);
      return `${label}: ${programLines.has(match[1]!) ? body : prose(body)}`;
    })
    .join('\n');
}

/**
 * Whether a text is a copied OEIS record: every line that is not blank is in the internal format. Prose that quotes a
 * line of one is not a record.
 */
export const isOeisRecord = (text: string): boolean => {
  const lines = text
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .filter((line) => line.trim());
  return lines.length > 0 && lines.every((line) => oeisLine.test(line));
};
