// 0.1.34 (#179, CH-55532): a model that writes a LaTeX command with one backslash in its tool call's JSON loses the
// backslash and the first letter: `\frac` arrives as a form feed and `rac`. Where only one command can have stood there,
// it is put back.

/** The commands that start with each letter JSON reads as an escape, without that letter. */
const commands: Readonly<Record<string, ReadonlySet<string>>> = {
  b: new Set(
    'ackslash ar ecause egin eta eth etween f ig igcap igcup igg iggl iggr igl igodot igoplus igotimes igr igsqcup iguplus igvee igwedge inom m mod oldsymbol ot owtie oxed oxplus oxtimes reve ullet'.split(
      ' '
    )
  ),
  f: new Set('box lat orall rac rak rown'.split(' ')),
  r: new Set(
    'Vert angle brace brack ceil estriction floor ho ight ightarrow ightharpoonup ightleftharpoons ightrightarrows ightsquigarrow m times vert'.split(
      ' '
    )
  ),
  // A tab or a line break is ordinary text. These are read only beside a certain loss, and only where what is left is no
  // word, symbol name or abbreviation that can start a line or a column: a line break before `exists`, `mid`, `leq` or
  // `eq` must never become the command that says the opposite.
  t: new Set('extbf extit extrm extsf heta herefore hickapprox hicksim ilde imes riangle rianglelefteq'.split(' ')),
  n: new Set('abla earrow otin warrow'.split(' ')),
};
const certain = /([\b\f]|\r(?!\n))([A-Za-z]+)/gu;
const beside = /([\t\n])([A-Za-z]+)/gu;
const letters: Readonly<Record<string, string>> = { '\b': 'b', '\f': 'f', '\r': 'r', '\t': 't', '\n': 'n' };

const restore = (text: string, pattern: RegExp) =>
  text.replace(pattern, (whole, control: string, rest: string) => {
    const letter = letters[control]!;
    return commands[letter]!.has(rest) ? `\\${letter}${rest}` : whole;
  });
function repairText(text: string): string {
  const repaired = restore(text, certain);
  return repaired === text ? text : restore(repaired, beside);
}
/** `value` with those commands restored in every string; everything else, and any other control character, unchanged. */
export function repairLatex(value: unknown): unknown {
  if (typeof value === 'string') return repairText(value);
  if (Array.isArray(value)) return value.map(repairLatex);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, repairLatex(item)]));
}
