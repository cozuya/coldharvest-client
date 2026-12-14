// Decode complete JSON escape tokens one layer at a time: collapsing adjacent
// backslashes eagerly can corrupt an encoded literal backslash followed by Unicode.
// Bound the number of layers; deeper unstable encodings are withheld conservatively.
export function containsEncodedText(value: string, needles: readonly string[]): boolean {
  return containsDecodedText(value, (text) => needles.some((needle) => needle.length > 0 && text.includes(needle)));
}

export function containsDecodedText(value: string, matches: (text: string) => boolean): boolean {
  const short: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
  for (let depth = 0; depth < 16; depth++) {
    if (matches(value)) return true;
    const decoded = value.replace(/\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (escape) =>
      escape[1] === 'u' ? String.fromCharCode(parseInt(escape.slice(2), 16)) : short[escape[1]!]!
    );
    if (decoded === value) return false;
    value = decoded;
  }
  return true;
}
