import { Tokenizer, TokenizerMode, type TokenHandler } from 'parse5';

/** The elements whose contents a parser reads as text, not markup (scripting on, as parse5's parser assumes). */
const textModes = new Map<string, Tokenizer['state']>([
  ['script', TokenizerMode.SCRIPT_DATA],
  ['style', TokenizerMode.RAWTEXT],
  ['xmp', TokenizerMode.RAWTEXT],
  ['iframe', TokenizerMode.RAWTEXT],
  ['noembed', TokenizerMode.RAWTEXT],
  ['noframes', TokenizerMode.RAWTEXT],
  ['noscript', TokenizerMode.RAWTEXT],
  ['title', TokenizerMode.RCDATA],
  ['textarea', TokenizerMode.RCDATA],
  ['plaintext', TokenizerMode.PLAINTEXT],
]);

/**
 * Each start tag of a page, in order, until `visit` returns true. parse5's tokenizer reads the page in one linear pass
 * and builds no tree: a tree builder can multiply misnested formatting elements into far more nodes than the page has
 * bytes, so a small hostile page could exhaust memory before a check's deadline could stop it.
 */
export function startTags(
  html: string,
  visit: (name: string, attribute: (name: string) => string | null) => boolean | undefined
): void {
  let done = false;
  const ignore = () => {};
  const handler: TokenHandler = {
    onStartTag(token) {
      if (!done)
        done = visit(token.tagName, (name) => token.attrs.find((entry) => entry.name === name)?.value ?? null) === true;
      const mode = textModes.get(token.tagName);
      if (mode !== undefined) tokenizer.state = mode;
    },
    onEndTag: ignore,
    onComment: ignore,
    onDoctype: ignore,
    onEof: ignore,
    onCharacter: ignore,
    onNullCharacter: ignore,
    onWhitespaceCharacter: ignore,
  };
  const tokenizer = new Tokenizer({}, handler);
  tokenizer.write(html, true);
}
