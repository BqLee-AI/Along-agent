import { describe, expect, it } from 'bun:test';
import { SKILL_FILE_MAX_BYTES } from '@along/contracts';
import { invalidSkill, parseSkillFile, readSkillFile } from '../src/features/skills/import.js';
import { expectApplicationRejection } from './helpers/application-error.js';

describe('personal skill SKILL.md import parsing and size/encoding guards', () => {
  it.each([
    {
      label: 'standard LF frontmatter with extras and metadata mapping',
      raw: [
        '---',
        'name: weekly-summary',
        'description: Summarize weekly notes',
        'license: MIT',
        'compatibility: claude-code',
        'allowed-tools: read_file',
        'metadata:',
        '  team: ops',
        '  tier: standard',
        '---',
        'Always cite source headings.',
      ].join('\n'),
      expectedName: 'weekly-summary',
      expectedDescription: 'Summarize weekly notes',
      expectedBody: 'Always cite source headings.',
      expectedExtras: {
        license: 'MIT',
        compatibility: 'claude-code',
        'allowed-tools': 'read_file',
        metadata: { team: 'ops', tier: 'standard' },
      },
    },
    {
      label: 'UTF-8 BOM and CRLF line endings without optional extras',
      raw: '\uFEFF---\r\nname: release-notes\r\ndescription: Draft release notes\r\n---\r\nLine 1\r\nLine 2',
      expectedName: 'release-notes',
      expectedDescription: 'Draft release notes',
      expectedBody: 'Line 1\r\nLine 2',
      expectedExtras: {},
    },
  ])(
    'extracts skill fields, body, and allowed extras for $label',
    ({ raw, expectedName, expectedDescription, expectedBody, expectedExtras }) => {
      const preview = parseSkillFile(raw);
      expect(preview.name).toBe(expectedName);
      expect(preview.description).toBe(expectedDescription);
      expect(preview.body).toBe(expectedBody);
      expect(preview.extras).toEqual(expectedExtras);
    },
  );

  it.each([
    {
      label: 'missing opening frontmatter fence',
      raw: 'name: weekly-summary\nbody text',
      expectedMessage: 'SKILL.md must start with YAML frontmatter',
    },
    {
      label: 'unclosed frontmatter fence',
      raw: '---\nname: weekly-summary\ndescription: missing end',
      expectedMessage: 'SKILL.md frontmatter is not closed',
    },
    {
      label: 'duplicate YAML keys in frontmatter',
      raw: '---\nname: first\nname: second\ndescription: dup\n---\nbody',
      expectedMessage: 'SKILL.md frontmatter must be valid YAML without duplicate keys or aliases',
    },
    {
      label: 'YAML anchor/alias expansion attempt',
      raw: '---\nbase: &a hello\nname: *a\ndescription: alias\n---\nbody',
      expectedMessage: 'SKILL.md frontmatter must be valid YAML without duplicate keys or aliases',
    },
    {
      label: 'non-mapping YAML root (sequence)',
      raw: '---\n- item1\n- item2\n---\nbody',
      expectedMessage: 'SKILL.md frontmatter must be a mapping with text keys',
    },
    {
      label: 'non-string frontmatter key',
      raw: '---\n123: numeric-key\nname: valid-name\ndescription: desc\n---\nbody',
      expectedMessage: 'SKILL.md frontmatter must be a mapping with text keys',
    },
    {
      label: 'non-string metadata key',
      raw: '---\nname: valid-name\ndescription: desc\nmetadata:\n  42: bad\n---\nbody',
      expectedMessage: 'SKILL.md metadata keys must be text',
    },
    {
      label: 'missing required description field',
      raw: '---\nname: valid-name\n---\nbody',
      expectedMessage: 'invalid skill fields',
    },
    {
      label: 'empty instruction body after frontmatter',
      raw: '---\nname: valid-name\ndescription: desc\n---\n   ',
      expectedMessage: 'invalid skill fields',
    },
  ])('rejects $label with HTTP 422 VALIDATION_ERROR', ({ raw, expectedMessage }) => {
    expect(() => parseSkillFile(raw)).toThrow(expectedMessage);
    try {
      parseSkillFile(raw);
    } catch (error) {
      expect(error).toMatchObject({ code: 422, errorCode: 'VALIDATION_ERROR' });
    }
  });

  it('normalizes exact declarations without widening unknown names', () => {
    const raw =
      '---\nname: sample\ndescription: ok\nallowed-tools: "search  mcp__server__read\\tload_skill search"\n---\nHello';
    expect(parseSkillFile(raw)).toMatchObject({
      allowed_tools: ['search', 'mcp__server__read', 'load_skill'],
    });
    expect(
      parseSkillFile(raw.replace('search  mcp__server__read\\tload_skill search', '   ')),
    ).toMatchObject({
      allowed_tools: null,
    });
  });

  it.each(['read*', 'read_file(path)', 'read/file', 'mcp__server', 'READ_FILE'])(
    'rejects invalid exact declaration %s',
    (name) => {
      const raw = `---\nname: sample\ndescription: ok\nallowed-tools: "${name}"\n---\nHello`;
      expect(() => parseSkillFile(raw)).toThrow('invalid skill fields');
    },
  );

  it('reads valid UTF-8 body including leading BOM within the 64 KiB budget', async () => {
    const content = '\uFEFF---\nname: sample\ndescription: ok\n---\nHello';
    const request = new Request('http://local.test/import', {
      method: 'POST',
      body: content,
    });
    expect(await readSkillFile(request)).toBe(content);
  });

  it.each([
    {
      label: 'declared content-length exceeding 64 KiB',
      request: () =>
        new Request('http://local.test/import', {
          method: 'POST',
          headers: { 'content-length': String(SKILL_FILE_MAX_BYTES + 1) },
          body: 'small',
        }),
      expectedMessage: 'SKILL.md must be at most 64 KiB',
    },
    {
      label: 'streamed body exceeding 64 KiB without oversized content-length header',
      request: () =>
        new Request('http://local.test/import', {
          method: 'POST',
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(SKILL_FILE_MAX_BYTES).fill(0x61));
              controller.enqueue(new Uint8Array([0x62]));
              controller.close();
            },
          }),
        }),
      expectedMessage: 'SKILL.md must be at most 64 KiB',
    },
    {
      label: 'empty request body',
      request: () => new Request('http://local.test/import', { method: 'POST', body: '' }),
      expectedMessage: 'SKILL.md is required',
    },
    {
      label: 'null request body',
      request: () => new Request('http://local.test/import', { method: 'POST' }),
      expectedMessage: 'SKILL.md is required',
    },
    {
      label: 'invalid UTF-8 byte sequence',
      request: () =>
        new Request('http://local.test/import', {
          method: 'POST',
          body: new Uint8Array([0xff, 0xfe, 0x00]),
        }),
      expectedMessage: 'SKILL.md must be valid UTF-8',
    },
  ])('rejects $label before parsing YAML', async ({ request, expectedMessage }) => {
    await expectApplicationRejection(readSkillFile(request()), {
      code: 422,
      errorCode: 'VALIDATION_ERROR',
      message: expectedMessage,
    });
  });

  it('records only first issue per field path on a null-prototype details object', () => {
    const err = invalidSkill('invalid skill fields', [
      { code: 'custom', path: ['name'], message: 'first error' },
      { code: 'custom', path: ['name'], message: 'second error' },
      { code: 'custom', path: [], message: 'root error ignored' },
    ]);
    expect(err.code).toBe(422);
    expect(err.details).toEqual({ fields: { name: 'first error' } });
    expect(Object.getPrototypeOf((err.details as { fields: object }).fields)).toBeNull();
  });
});
