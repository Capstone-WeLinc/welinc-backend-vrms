// Shared by the job order PDF (spec 0038) and the report PDF (spec 0041).

/** The extra characters of Windows-1252 (0x80 to 0x9F) that the built in fonts can draw. */
const CP1252_EXTRAS = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'.split(''));

/**
 * AC-25: every string goes through here first. pdf-lib's built in fonts use WinAnsi and throw on
 * anything else (emoji, most non Latin scripts), so those become "?". Tabs and other control
 * characters become spaces; line breaks stay for the wrapper.
 */
export function winAnsi(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === '\n') out += ch;
    else if (code < 0x20 || code === 0x7f) out += ' ';
    else if (code <= 0x7e || (code >= 0xa0 && code <= 0xff)) out += ch;
    else if (CP1252_EXTRAS.has(ch)) out += ch;
    else out += '?';
  }
  return out;
}
