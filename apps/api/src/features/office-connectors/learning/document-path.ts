import { FeishuError } from './feishu.js';
import type { LearningSources, RootKind } from './sources.js';

/** Direct Docx access can survive a move out of the approved folder; verify its exact path. */
export async function documentAtPath(
  office: LearningSources,
  token: string,
  root: { kind: Exclude<RootKind, 'calendar'>; remoteId: string },
  path: readonly string[],
): Promise<string | null> {
  let parent: string | undefined;
  let pageBudget = 80;
  for (const [index, component] of path.entries()) {
    const seen = new Set<string>();
    let page: string | undefined;
    let match;
    for (;;) {
      if (pageBudget-- === 0) throw new FeishuError('too_large');
      const result = await office.page(token, root.kind, root.remoteId, parent, page, '50');
      match = result.items.find((entry) => entry.id === component);
      if (match || !result.next) break;
      if (seen.has(result.next)) throw new FeishuError('temporary_failure');
      seen.add(result.next);
      page = result.next;
    }
    if (!match) return null;
    if (index === path.length - 1) return match.format === 'docx' ? match.object : null;
    if (!match.descend) return null;
    parent = component;
  }
  return null;
}
