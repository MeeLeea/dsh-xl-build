/**
 * UTF-8 byte-budget trimming shared by edge envelopes and workflow memory.
 *
 * Both consumers cut text at a configured byte ceiling without splitting a
 * code point; keeping one implementation means the two limits behave the same.
 */

/**
 * Cut text to a UTF-8 byte budget without splitting a code point.
 * @param text - the text to trim.
 * @param maxBytes - the byte ceiling.
 * @returns the longest prefix whose UTF-8 length is at most `maxBytes`.
 */
export function cutToBytes(text: string, maxBytes: number): string {
  let bytes = 0
  let kept = ''
  for (const codePoint of text) {
    const size = Buffer.byteLength(codePoint, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    kept += codePoint
  }
  return kept
}
