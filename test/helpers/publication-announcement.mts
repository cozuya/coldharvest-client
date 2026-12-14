/** An offline author response with the same Markdown structure requested by ch publish. */
export function publicationManuscript(
  title: string,
  claim: string,
  declaration: string,
  copyright: string,
  date: string
) {
  return (
    [
      '# ' + title,
      '> ' + claim,
      'The source asks whether the proposed property always holds. The checked construction answers that question in the stated case.',
      '## The question and what is proved',
      '> Does the property hold in every case?',
      '```math\nx=x\n```',
      '| Statement | Status | Lean declaration |\n| --- | --- | --- |\n| The checked statement | Formalized | `' +
        declaration +
        '` |\n| Other cases | Not addressed | — |',
      '## Proof overview',
      '1. Construct the example.\n2. Verify its defining property.',
      '## The checked Lean statement',
      'The indexed variables encode the objects of the question.',
      '## Provenance',
      'The repository owner directed the work. The solver proposed the argument and the formalizer checked it in Lean.\n\nOn statement correspondence: an independent model reviewed the theorem against the question.',
      '## Discovery and novelty-checking summary',
      'The search on ' +
        date +
        ' covered the original paper and related constructions. See [PRIOR_ART.md](PRIOR_ART.md).',
      copyright,
    ].join('\n\n') + '\n'
  );
}
