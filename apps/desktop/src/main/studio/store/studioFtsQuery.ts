const maxFtsQueryTokens = 16;

/**
 * Turns arbitrary search text into safe quoted FTS5 literal phrase tokens, all
 * of which must match, so punctuation (`.`, `-`, `/`, `"`, `:`, `(`, `*`), NUL
 * bytes, or bare boolean operators can never trigger FTS5 syntax errors or
 * column injection. A token also matches words that begin with it, once it has
 * `minPrefixLength` characters: a shorter one can begin so many words that a
 * large index takes seconds. `undefined` when there is nothing to search for.
 */
export const quoteFtsQuery = (raw: string, minPrefixLength = 1): string | undefined => {
  const tokens = raw
    .replaceAll("\0", " ")
    .trim()
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .slice(0, maxFtsQueryTokens)
    .map((token) => {
      // The prefix applies to the last word FTS5 finds in the token, not to all of it.
      const lastWord = token.match(/[\p{L}\p{N}\p{Co}\p{M}]+/gu)?.at(-1) ?? "";
      const quoted = `"${token.replaceAll('"', '""')}"`;
      return lastWord.length >= minPrefixLength ? `${quoted}*` : quoted;
    });
  return tokens.length === 0 ? undefined : tokens.join(" ");
};
