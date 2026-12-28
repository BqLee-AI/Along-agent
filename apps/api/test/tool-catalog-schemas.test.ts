import { describe, expect, test } from 'bun:test';
import {
  BOT_CATALOG_MAX_JSON_BYTES,
  DELEGATION_TOOL_DEFINITIONS,
  LOAD_SKILL_RESERVED_TOOL_DEFINITION,
  R3_COMPACT_MEMORY_TOOL_DEFINITIONS,
  R3_MEMORY_SOURCE_TOOL_DEFINITION,
  R3_MEMORY_TOOL_DEFINITIONS,
  RESTRICTED_LIST_TASKS_TOOL_DEFINITION,
} from '../src/agent/tools/catalog.js';
import { TOOL_INPUT_SCHEMAS } from '../src/agent/tools/schemas.js';
import { HarnessToolSchema } from '../src/platform/harness-contracts';

const ALL_DESCRIPTORS = [
  RESTRICTED_LIST_TASKS_TOOL_DEFINITION,
  LOAD_SKILL_RESERVED_TOOL_DEFINITION,
  ...R3_MEMORY_TOOL_DEFINITIONS,
  ...R3_COMPACT_MEMORY_TOOL_DEFINITIONS,
  R3_MEMORY_SOURCE_TOOL_DEFINITION,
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

    const desktopUse = byName.get('desktop_use')!.parameters as {
      properties: {
        type: { enum: string[] };
        steps: { items: { properties: { type: { enum: string[] } }; required: string[] } };
      };
      required: string[];
    };
    expect(desktopUse.required).toEqual(['type']);
    expect(desktopUse.properties.type.enum).toHaveLength(19);
    expect(desktopUse.properties.steps.items.required).toEqual(['type']);
    expect(desktopUse.properties.steps.items.properties.type.enum).toHaveLength(14);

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
