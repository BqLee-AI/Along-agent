import { describe, expect, test } from 'bun:test';
import { workspaceResultSchema } from '@along/contracts';
import { cloudDirectChildren } from '../src/features/workspaces/cloud/files.js';
import {
  canonicalRelativePath,
  strictUtf8,
  hashBytes,
  utf8Bytes,
  WorkspaceDeniedError,
} from '../src/features/workspaces/registry/path-policy.js';
import { compileWorkspaceEdit } from '../src/features/workspaces/write/replace.js';

describe('cloud workspace paths and text contracts', () => {
  test('rejects noncanonical and host-special paths without normalizing aliases', () => {
    for (const value of [
      '/a',
      'a//b',
      'a/../b',
      'a/./b',
      'a/',
      'a\\b',
      'C:/a',
      'a\u0000b',
      'a\u001fb',
      'a/NUL.txt',
      'a/b.',
    ]) {
      expect(() => canonicalRelativePath(value)).toThrow(WorkspaceDeniedError);
    }
    expect(() => canonicalRelativePath('')).toThrow(WorkspaceDeniedError);
    expect(canonicalRelativePath('', true)).toBe('');
    expect(canonicalRelativePath('资料/文档.txt')).toBe('资料/文档.txt');
  });

  test('lists only direct children, including deduplicated virtual directories and sibling prefix isolation', () => {
    const paths = [
      'notes/a.md',
      'notes/sub/one.md',
      'notes/sub/two.md',
      'notes-archive/b.md',
      'root.txt',
    ];
    expect(cloudDirectChildren(paths, '')).toEqual([
      { path: 'notes', kind: 'directory' },
      { path: 'notes-archive', kind: 'directory' },
      { path: 'root.txt', kind: 'file' },
    ]);
    expect(cloudDirectChildren(paths, 'notes')).toEqual([
      { path: 'notes/a.md', kind: 'file' },
      { path: 'notes/sub', kind: 'directory' },
    ]);
    expect(cloudDirectChildren(paths, 'notes/sub')).toEqual([
      { path: 'notes/sub/one.md', kind: 'file' },
      { path: 'notes/sub/two.md', kind: 'file' },
    ]);
  });

  test('frozen replacement preserves the exact UTF-8 BOM, CRLF and trailing whitespace', () => {
    const raw = Buffer.from('\uFEFFbefore\r\n旧文本\r\nafter  \r\n');
    const baseline = strictUtf8(raw);
    const expected = Buffer.from('\uFEFFbefore\r\n新文本\r\nafter  \r\n');
    expect(utf8Bytes(baseline)).toEqual(raw);
    expect(
      compileWorkspaceEdit(baseline, { kind: 'literal', old_text: '旧文本', new_text: '新文本' }),
    ).toEqual({
      ok: true,
      exact_new_content: strictUtf8(expected),
      new_version: hashBytes(expected),
    });
    expect(() => strictUtf8(Buffer.from([0xc0, 0xaf]))).toThrow(TypeError);
  });

  test('design-14 conflict results cannot be represented as an applied or nonzero-write outcome', () => {
    const conflict = {
      kind: 'edit_conflict',
      workspace_id: 'workspace',
      path: 'notes/a.md',
      invocation_id: '00000000-0000-4000-8000-000000000001',
      args_hash: 'args',
      base_version: hashBytes(Buffer.from('old')),
      actual_version: hashBytes(Buffer.from('changed')),
      reason: 'version_changed',
      zero_write: true,
    };
    expect(workspaceResultSchema.safeParse(conflict).success).toBe(true);
    expect(workspaceResultSchema.safeParse({ ...conflict, zero_write: false }).success).toBe(false);
    expect(workspaceResultSchema.safeParse({ ...conflict, kind: 'edit_applied' }).success).toBe(
      false,
    );
  });
});
