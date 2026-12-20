import type { WorkspaceReadResult } from '@along/contracts';

export const WORKSPACE_MAX_RESULT_BYTES = 240_000;

export function directChild(directory: string, relative: string) {
  const prefix = directory ? `${directory}/` : '';
  if (!relative.startsWith(prefix) || relative === directory) return undefined;
  const slash = relative.indexOf('/', prefix.length);
  return slash === -1
    ? { path: relative, kind: 'file' as const }
    : { path: relative.slice(0, slash), kind: 'directory' as const };
}

export function* grepLines(read: WorkspaceReadResult, literal: string) {
  for (const [index, text] of read.content.split(/\r\n|\n|\r/u).entries()) {
    if (text.includes(literal))
      yield { path: read.path, line: index + 1, text, version: read.version };
  }
}
