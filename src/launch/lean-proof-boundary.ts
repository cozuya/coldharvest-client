const armTail = /\s[^\n]*=>/uy;
const pairTail = /[^\n|]*=>/uy;
export function proofBoundary(declaration: string): { start: number; body: number } | null {
  const delimiters =
    /:=|\||(?<=[ \t\n])where\b|(?<![\p{L}\p{M}\p{N}_'.])(?:let|have|letI|haveI)(?![\p{L}\p{M}\p{N}_'!?])|[({\[⟨⦃⟦)\]}⟩⦄⟧]/gu;
  let depth = 0,
    bindings = 0,
    bars = 0;
  for (const { 0: text, index } of declaration.matchAll(delimiters)) {
    if ('([{⟨⦃⟦'.includes(text)) depth++;
    else if (')]}⟩⦄⟧'.includes(text)) depth = Math.max(0, depth - 1);
    else if (depth > 0) continue;
    else if (text === '|') {
      // An equation arm either begins its line (alternatives such as `| a | b =>`
      // repeat the bar) or follows whitespace and reaches `=>` without another bar.
      // Absolute-value bars come in pairs, so a closing bar is never an arm.
      let column = index;
      while (column > 0 && (declaration[column - 1] === ' ' || declaration[column - 1] === '\t')) column--;
      const lineLeading = column === 0 || declaration[column - 1] === '\n';
      // Sticky scans stop at the line end (leading bar) or the next bar.
      armTail.lastIndex = pairTail.lastIndex = index + 1;
      if (
        (lineLeading && armTail.test(declaration)) ||
        (bars % 2 === 0 && /\s/u.test(declaration[index - 1] ?? '') && pairTail.test(declaration))
      )
        return { start: index, body: index };
      bars++;
    } else if (text === ':=') {
      // A let or have binding in the statement owns the next assignment.
      if (bindings > 0) bindings--;
      else return { start: index, body: index + text.length };
    } else if (text === 'where') return { start: index, body: index };
    else bindings++;
  }
  return null;
}
