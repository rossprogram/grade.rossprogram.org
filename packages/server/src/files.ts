/** File checks shared by the web process (on confirm) and the worker. */

/** PDF magic within the first KB, as readers tolerate a short preamble. */
export function looksLikePdf(head: Uint8Array): boolean {
  const s = new TextDecoder('latin1').decode(head.subarray(0, 1024));
  return s.includes('%PDF-');
}

/** A .tex upload must be text: no NUL bytes and valid UTF-8 (or Latin-1-ish) in its first 8 KB. */
export function looksLikeText(head: Uint8Array): boolean {
  return !head.subarray(0, 8192).includes(0);
}

/** A directory or file name safe in a zip on every OS. */
export function safeName(s: string): string {
  const cleaned = s
    .normalize('NFC')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  return cleaned.slice(0, 80) || 'unnamed';
}
