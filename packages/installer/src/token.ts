/**
 * Whether a Token can travel in an `authorization` header.
 *
 * @remarks
 * `fetch` refuses a value that cannot, with an error that quotes the whole header, Token
 * included, so such a value must be stopped before it gets there. Trailing whitespace is
 * accepted, because `fetch` strips it from the end of a header. Leading whitespace is not:
 * it lands in the middle of `Bearer <token>`.
 *
 * @param token - The Token about to be used.
 * @returns `false` when it holds a line break or another character a header cannot carry.
 * @example
 * ```ts
 * isSendableToken("sk_line\nbreak"); // -> false
 * ```
 */
export function isSendableToken(token: string): boolean {
  return /^[\t\x20-\x7e\x80-\xff]*$/.test(token.replace(/[\t\n\r ]+$/, ""));
}
