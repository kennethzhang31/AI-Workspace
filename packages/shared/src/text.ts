/** UTF-8 length of a string, counting a lone surrogate as the 3 bytes of U+FFFD. */
export function utf8Length(text: string) {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * The longest prefix within `maxChars` UTF-16 units and `maxBytes` UTF-8 bytes that does not
 * split a surrogate pair, so a cut never leaves half an emoji.
 */
export function cutText(text: string, maxChars: number, maxBytes = Number.POSITIVE_INFINITY) {
  if (text.length <= maxChars && maxBytes === Number.POSITIVE_INFINITY) return text;
  let end = 0;
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (end + char.length > maxChars || bytes + size > maxBytes) break;
    end += char.length;
    bytes += size;
  }
  return text.slice(0, end);
}

/** Removes `<tag>` markers until none remain, so nested or spaced ones cannot close a fence. */
export function stripFence(text: string, tag: string) {
  const marker = new RegExp(`<\\s*/?\\s*${tag}\\s*>`, 'gi');
  let result = text;
  for (let before = ''; before !== result; ) {
    before = result;
    result = result.replace(marker, '');
  }
  return result;
}
