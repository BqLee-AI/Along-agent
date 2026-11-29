import { TOOL_INPUT_SCHEMAS } from './schemas.js';

/** Recognize standalone HTTPS links, including angle and parenthesis wrappers. */
export function* browserLinks(text: string): Generator<string, void> {
  const links =
    /(?:^|[\s<「『（。，、；！？])(?:\[[^\]\r\n]*\]\(|\()?(https:\/\/[^\s<>"'`「」『』（）。，、；！？]+)/giu;
  for (const match of text.matchAll(links)) {
    let url = match[1]!;
    if (match[0].slice(0, -url.length).endsWith('(')) {
      let depth = 0;
      for (let i = 0; i < url.length; i++) {
        if (url[i] === '(') depth++;
        if (url[i] === ')' && depth-- === 0) {
          url = url.slice(0, i);
          break;
        }
      }
    }
    if (TOOL_INPUT_SCHEMAS.browser_read_public_page.safeParse({ url }).success) yield url;
  }
}

export function hasBrowserLink(text: string, url: string): boolean {
  for (const link of browserLinks(text)) {
    if (link === url) return true;
  }
  return false;
}
