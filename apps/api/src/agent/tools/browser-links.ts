import { TOOL_INPUT_SCHEMAS } from './schemas.js';

const closingDelimiters: Readonly<Record<string, string>> = {
  '<': '>',
  '「': '」',
  '『': '』',
  '（': '）',
};

/** Recognize standalone HTTPS links, including angle and parenthesis wrappers. */
export function* browserLinks(text: string): Generator<string, void> {
  // Start at a whitespace boundary and consume the whole token before looking
  // for its closing delimiter. Punctuation in a bare URL is part of the URL.
  const links = /(?:^|\s)(\[[^\]\r\n]*\]\(|[<(「『（])?(https:\/\/\S+)/gu;
  for (const [, opener, token] of text.matchAll(links)) {
    let url = token!;
    if (opener?.endsWith('(')) {
      let depth = 0;
      let close = -1;
      for (let i = 0; i < url.length; i++) {
        if (url[i] === '(') depth++;
        if (url[i] === ')' && depth-- === 0) {
          close = i;
          break;
        }
      }
      if (close < 0) continue;
      url = url.slice(0, close);
    } else if (opener) {
      const closer = closingDelimiters[opener];
      if (!closer) continue;
      const close = url.indexOf(closer);
      if (close < 0) continue;
      url = url.slice(0, close);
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
