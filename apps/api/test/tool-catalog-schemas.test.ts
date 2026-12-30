import { describe, expect, test } from 'bun:test';
import {
  BOT_CATALOG_MAX_JSON_BYTES,
  DELEGATION_TOOL_DEFINITIONS,
  LOAD_SKILL_RESERVED_TOOL_DEFINITION,
  RESTRICTED_LIST_TASKS_TOOL_DEFINITION,
  selectDelegationToolDefinitions,
} from '../src/agent/tools/catalog.js';
import { PaginatedListTasksInputSchema, TOOL_INPUT_SCHEMAS } from '../src/agent/tools/schemas.js';
import { HarnessToolSchema } from '../src/platform/harness-contracts';

const ALL_DESCRIPTORS = [
  RESTRICTED_LIST_TASKS_TOOL_DEFINITION,
  LOAD_SKILL_RESERVED_TOOL_DEFINITION,
  ...DELEGATION_TOOL_DEFINITIONS,
];

describe('tool catalog schemas derived from gateway Zod schemas', () => {
  test('every exported descriptor is a valid HarnessTool with object parameters', () => {
    for (const tool of ALL_DESCRIPTORS) {
      const parsed = HarnessToolSchema.safeParse(tool);
      expect(parsed.success, `descriptor ${tool.name} failed HarnessToolSchema`).toBe(true);
      expect(tool.parameters.type, `descriptor ${tool.name} parameters.type`).toBe('object');
      expect(JSON.parse(JSON.stringify(tool.parameters))).toEqual(tool.parameters);
    }

    const totalBytes = Buffer.byteLength(JSON.stringify(DELEGATION_TOOL_DEFINITIONS), 'utf8');
    expect(totalBytes).toBeLessThan(BOT_CATALOG_MAX_JSON_BYTES);
  });

  test('every gateway TOOL_INPUT_SCHEMAS entry has a matching catalog descriptor', () => {
    const names = new Set(ALL_DESCRIPTORS.map((tool) => tool.name));
    for (const name of Object.keys(TOOL_INPUT_SCHEMAS)) {
      expect(names.has(name), `missing catalog descriptor for ${name}`).toBe(true);
    }
  });

  test('only the full cancel catalog exposes pagination arguments accepted by its list schema', () => {
    const restricted = selectDelegationToolDefinitions(['list_tasks'], [])[0]!;
    const full = selectDelegationToolDefinitions(
      ['list_tasks', 'get_task', 'cancel_reminder'],
      [],
    ).find(({ name }) => name === 'list_tasks')!;
    for (const [field, value] of [
      ['future_only', true],
      ['after_task_id', '07000000-0000-4000-8000-000000000001'],
    ] as const) {
      expect(restricted.parameters.properties).toBeDefined();
      expect(restricted.parameters.properties).not.toHaveProperty(field);
      expect(full.parameters.properties).toHaveProperty(field);
      expect(TOOL_INPUT_SCHEMAS.list_tasks.safeParse({ [field]: value }).success).toBe(false);
      expect(PaginatedListTasksInputSchema.safeParse({ [field]: value }).success).toBe(true);
    }
  });

  test('research rejects search-only metadata on reads and refuses duplicate sources', () => {
    const schema = TOOL_INPUT_SCHEMAS.browser_research_public_web;
    const source = '07000000-0000-4000-8000-000000000001:1';
    expect(schema.safeParse({ query: '公开模型 版本公告', purpose: 'unknown' }).success).toBe(
      false,
    );
    expect(schema.safeParse({ sources: [source], purpose: 'find_sources' }).success).toBe(false);
    expect(schema.safeParse({ sources: [source, source] }).success).toBe(false);
  });

  test('preferences accept no caller-supplied owner', () => {
    expect(
      TOOL_INPUT_SCHEMAS.get_user_prefs.safeParse({
        owner_id: '07000000-0000-4000-8000-000000000001',
      }).success,
    ).toBe(false);
  });

  test('preserves critical flattened union, nested batch, and override shapes', () => {
    const byName = new Map(DELEGATION_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

    const createReminder = byName.get('create_reminder')!.parameters as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(createReminder.required).toEqual(['raw_time_text', 'note', 'occurrence']);
    expect(createReminder.properties).toHaveProperty('time_kind', { const: 'elapsed' });
    expect(createReminder.properties).toHaveProperty('duration_seconds', {
      type: 'integer',
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
    });

    const cancelReminder = byName.get('cancel_reminder')!.parameters as { required: string[] };
    expect(cancelReminder.required).toEqual([
      'task_id',
      'expected_note',
      'expected_wall_time',
      'expected_timezone_id',
    ]);

    const browserUse = byName.get('browser_use')!.parameters as {
      properties: {
        type: { enum: string[] };
        actions: { items: { properties: { type: { enum: string[] } }; required: string[] } };
      };
      required: string[];
    };
    expect(browserUse.required).toEqual(['type']);
    expect(browserUse.properties.type.enum).toContain('wait_for');
    expect(browserUse.properties.type.enum).toContain('batch');
    expect(browserUse.properties.type.enum).toHaveLength(22);
    expect(browserUse.properties.actions.items.required).toEqual(['type']);
    expect(browserUse.properties.actions.items.properties.type.enum).toEqual([
      'click',
      'hover',
      'fill',
      'select',
      'press',
      'scroll',
    ]);

    const research = byName.get('browser_research_public_web')!.parameters as {
      properties: { query: { description?: string }; sources: { uniqueItems?: boolean } };
      required: string[];
    };
    expect(research.required).toEqual([]);
    expect(research.properties.query.description).toContain('公开检索词');
    expect(research.properties.sources.uniqueItems).toBe(true);

    const updateRecurring = byName.get('update_recurring_reminder')!.parameters as {
      oneOf: Array<{ properties: Record<string, { description?: string }> }>;
    };
    expect(updateRecurring.oneOf).toHaveLength(4);
    expect(updateRecurring.oneOf[3]!.properties.original_slot_wall_time!.description).toContain(
      'YYYY-MM-DDTHH:mm:ss',
    );
  });
});
