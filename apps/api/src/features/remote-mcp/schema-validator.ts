import { canonicalJson } from '../../platform/canonical-json.js';

export const MAX_MCP_SCHEMA_JSON_BYTES = 16_384;
const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_NODES = 256;
const MAX_ENUM_VALUES = 64;
const MAX_RUNTIME_NODES = 2048;

const ALLOWED_STANDARD_SCHEMAS = new Set([
  'http://json-schema.org/draft-07/schema#',
  'https://json-schema.org/draft/2020-12/schema',
]);

const BASE_ANNOTATION_KEYS = new Set(['type', 'title', 'description']);
const OBJECT_KEYS = new Set([
  ...BASE_ANNOTATION_KEYS,
  'properties',
  'required',
  'additionalProperties',
  'minProperties',
  'maxProperties',
]);
const ARRAY_KEYS = new Set([
  ...BASE_ANNOTATION_KEYS,
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
]);
const STRING_KEYS = new Set([...BASE_ANNOTATION_KEYS, 'minLength', 'maxLength', 'enum']);
const NUMBER_KEYS = new Set([
  ...BASE_ANNOTATION_KEYS,
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'enum',
]);
const SCALAR_KEYS = new Set([...BASE_ANNOTATION_KEYS, 'enum']);

type SchemaValidationResult =
  | { ok: true; schema: Record<string, unknown> }
  | { ok: false; reason: string };

type ArgumentValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function unicodeCodePointLength(value: string): number {
  return Array.from(value).length;
}

function validateSchemaNode(
  node: unknown,
  depth: number,
  state: { nodes: number },
  isRoot: boolean,
): string | null {
  if (depth > MAX_SCHEMA_DEPTH) return 'schema nesting depth exceeded';
  if (++state.nodes > MAX_SCHEMA_NODES) return 'schema node budget exceeded';
  if (!isPlainObject(node)) return 'schema node must be a plain object';

  const type = node.type;
  if (typeof type !== 'string') return 'schema node must declare a single string type';
  if (isRoot && type !== 'object') return 'root input schema must have type "object"';

  let allowedKeys: Set<string>;
  switch (type) {
    case 'object':
      allowedKeys = OBJECT_KEYS;
      break;
    case 'array':
      allowedKeys = ARRAY_KEYS;
      break;
    case 'string':
      allowedKeys = STRING_KEYS;
      break;
    case 'number':
    case 'integer':
      allowedKeys = NUMBER_KEYS;
      break;
    case 'boolean':
    case 'null':
      allowedKeys = SCALAR_KEYS;
      break;
    default:
      return `unsupported schema type "${type}"`;
  }

  for (const key of Object.keys(node)) {
    if (isRoot && key === '$schema') {
      if (typeof node.$schema !== 'string' || !ALLOWED_STANDARD_SCHEMAS.has(node.$schema)) {
        return 'unsupported $schema value';
      }
      continue;
    }
    if (!allowedKeys.has(key)) {
      return `unsupported schema keyword "${key}"`;
    }
  }

  if (
    node.title !== undefined &&
    (typeof node.title !== 'string' || node.title.length > 256 || node.title.includes('\0'))
  ) {
    return 'invalid schema title';
  }
  if (
    node.description !== undefined &&
    (typeof node.description !== 'string' ||
      node.description.length > 4096 ||
      node.description.includes('\0'))
  ) {
    return 'invalid schema description';
  }

  if (type === 'object') {
    const properties = node.properties;
    if (properties !== undefined && !isPlainObject(properties)) {
      return 'object properties must be a plain object';
    }
    const propMap = properties ?? {};
    for (const [propName, propSchema] of Object.entries(propMap)) {
      if (!propName || propName.length > 256 || propName.includes('\0')) {
        return 'invalid property name';
      }
      const err = validateSchemaNode(propSchema, depth + 1, state, false);
      if (err) return err;
    }
    // Reject open objects (`additionalProperties: true` or schema); only explicit `false` or omitted closed-object is accepted.
    if (node.additionalProperties !== undefined && node.additionalProperties !== false) {
      return 'object additionalProperties must be false';
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required)) return 'required must be an array';
      const seen = new Set<string>();
      for (const req of node.required) {
        if (typeof req !== 'string' || seen.has(req) || !Object.hasOwn(propMap, req)) {
          return 'required entries must be unique declared property names';
        }
        seen.add(req);
      }
    }
    if (node.minProperties !== undefined && !isNonNegativeSafeInt(node.minProperties)) {
      return 'invalid minProperties';
    }
    if (node.maxProperties !== undefined && !isNonNegativeSafeInt(node.maxProperties)) {
      return 'invalid maxProperties';
    }
    if (
      typeof node.minProperties === 'number' &&
      typeof node.maxProperties === 'number' &&
      node.minProperties > node.maxProperties
    ) {
      return 'minProperties exceeds maxProperties';
    }
    return null;
  }

  if (type === 'array') {
    if (node.items === undefined || Array.isArray(node.items)) {
      return 'array schema requires a single items sub-schema';
    }
    const err = validateSchemaNode(node.items, depth + 1, state, false);
    if (err) return err;
    if (node.minItems !== undefined && !isNonNegativeSafeInt(node.minItems)) {
      return 'invalid minItems';
    }
    if (node.maxItems !== undefined && !isNonNegativeSafeInt(node.maxItems)) {
      return 'invalid maxItems';
    }
    if (
      typeof node.minItems === 'number' &&
      typeof node.maxItems === 'number' &&
      node.minItems > node.maxItems
    ) {
      return 'minItems exceeds maxItems';
    }
    if (node.uniqueItems !== undefined && typeof node.uniqueItems !== 'boolean') {
      return 'invalid uniqueItems';
    }
    return null;
  }

  if (type === 'string') {
    if (node.minLength !== undefined && !isNonNegativeSafeInt(node.minLength)) {
      return 'invalid minLength';
    }
    if (node.maxLength !== undefined && !isNonNegativeSafeInt(node.maxLength)) {
      return 'invalid maxLength';
    }
    if (
      typeof node.minLength === 'number' &&
      typeof node.maxLength === 'number' &&
      node.minLength > node.maxLength
    ) {
      return 'minLength exceeds maxLength';
    }
    if (node.enum !== undefined) {
      if (
        !Array.isArray(node.enum) ||
        node.enum.length === 0 ||
        node.enum.length > MAX_ENUM_VALUES
      ) {
        return 'invalid string enum';
      }
      const seen = new Set<string>();
      for (const item of node.enum) {
        if (typeof item !== 'string' || item.includes('\0') || seen.has(item)) {
          return 'invalid string enum entry';
        }
        seen.add(item);
      }
    }
    return null;
  }

  if (type === 'number' || type === 'integer') {
    for (const boundKey of [
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
    ] as const) {
      if (node[boundKey] !== undefined && !isFiniteNumber(node[boundKey])) {
        return `invalid ${boundKey}`;
      }
    }
    if (
      typeof node.minimum === 'number' &&
      typeof node.maximum === 'number' &&
      node.minimum > node.maximum
    ) {
      return 'minimum exceeds maximum';
    }
    if (
      typeof node.exclusiveMinimum === 'number' &&
      typeof node.exclusiveMaximum === 'number' &&
      node.exclusiveMinimum >= node.exclusiveMaximum
    ) {
      return 'exclusiveMinimum must be less than exclusiveMaximum';
    }
    if (node.enum !== undefined) {
      if (
        !Array.isArray(node.enum) ||
        node.enum.length === 0 ||
        node.enum.length > MAX_ENUM_VALUES
      ) {
        return 'invalid numeric enum';
      }
      const seen = new Set<number>();
      for (const item of node.enum) {
        if (
          !isFiniteNumber(item) ||
          (type === 'integer' && !Number.isSafeInteger(item)) ||
          seen.has(item)
        ) {
          return 'invalid numeric enum entry';
        }
        seen.add(item);
      }
    }
    return null;
  }

  if (type === 'boolean') {
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > 2) {
        return 'invalid boolean enum';
      }
      const seen = new Set<boolean>();
      for (const item of node.enum) {
        if (typeof item !== 'boolean' || seen.has(item)) return 'invalid boolean enum entry';
        seen.add(item);
      }
    }
    return null;
  }

  // type === 'null'
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length !== 1 || node.enum[0] !== null) {
      return 'invalid null enum';
    }
  }
  return null;
}

/**
 * Pure-data validator verifying that an MCP tool inputSchema stays strictly within
 * the supported non-compiling JSON Schema subset (no $ref, combinators, regex,
 * format, default, open objects, unknown keywords, eval, or external fetches).
 */
export function validateSupportedMcpInputSchema(schema: unknown): SchemaValidationResult {
  if (!isPlainObject(schema)) {
    return { ok: false, reason: 'inputSchema must be a plain object' };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return { ok: false, reason: 'inputSchema is not JSON serializable' };
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_MCP_SCHEMA_JSON_BYTES) {
    return { ok: false, reason: 'inputSchema exceeds 16 KiB limit' };
  }
  const state = { nodes: 0 };
  const err = validateSchemaNode(schema, 0, state, true);
  if (err) return { ok: false, reason: err };
  return { ok: true, schema };
}

function validateValueAgainstNode(
  schema: Record<string, unknown>,
  value: unknown,
  depth: number,
  state: { work: number },
): string | null {
  if (depth > MAX_SCHEMA_DEPTH) return 'argument nesting depth exceeded';
  if (++state.work > MAX_RUNTIME_NODES) return 'argument traversal budget exceeded';

  const type = schema.type as string;
  if (type === 'object') {
    if (!isPlainObject(value)) return 'expected object';
    const properties =
      (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    const required = (schema.required as string[] | undefined) ?? [];
    const keys = Object.keys(value);

    for (const req of required) {
      if (!Object.hasOwn(value, req)) return `missing required property "${req}"`;
    }
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      return 'too few object properties';
    }
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) {
      return 'too many object properties';
    }
    // Always enforce closed object semantics; undeclared keys cannot pass through.
    for (const key of keys) {
      if (!Object.hasOwn(properties, key)) {
        return `unexpected property "${key}"`;
      }
      const err = validateValueAgainstNode(properties[key]!, value[key], depth + 1, state);
      if (err) return err;
    }
    return null;
  }

  if (type === 'array') {
    if (!Array.isArray(value)) return 'expected array';
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return 'array shorter than minItems';
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return 'array longer than maxItems';
    }
    const itemSchema = schema.items as Record<string, unknown>;
    const seen = schema.uniqueItems === true ? new Set<string>() : null;
    for (const entry of value) {
      const err = validateValueAgainstNode(itemSchema, entry, depth + 1, state);
      if (err) return err;
      if (seen) {
        const key = canonicalJson(entry, 'invalid array element');
        if (seen.has(key)) return 'duplicate array items';
        seen.add(key);
      }
    }
    return null;
  }

  if (type === 'string') {
    if (typeof value !== 'string' || value.includes('\0')) return 'expected string';
    const length = unicodeCodePointLength(value);
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      return 'string shorter than minLength';
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      return 'string longer than maxLength';
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return 'string not in enum';
    }
    return null;
  }

  if (type === 'number' || type === 'integer') {
    if (!isFiniteNumber(value)) return `expected ${type}`;
    if (type === 'integer' && !Number.isSafeInteger(value)) return 'expected integer';
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return 'number below minimum';
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return 'number above maximum';
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      return 'number at or below exclusiveMinimum';
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      return 'number at or above exclusiveMaximum';
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return 'number not in enum';
    }
    return null;
  }

  if (type === 'boolean') {
    if (typeof value !== 'boolean') return 'expected boolean';
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return 'boolean not in enum';
    }
    return null;
  }

  if (type === 'null') {
    if (value !== null) return 'expected null';
    return null;
  }

  return 'unsupported schema type';
}

/**
 * Validates runtime tool arguments against a frozen supported inputSchema using
 * pure data traversal. Performs no type coercion, default filling, or code generation.
 */
export function validateMcpToolArguments(schema: unknown, args: unknown): ArgumentValidationResult {
  const checked = validateSupportedMcpInputSchema(schema);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const state = { work: 0 };
  const err = validateValueAgainstNode(checked.schema, args, 0, state);
  if (err) return { ok: false, reason: err };
  return { ok: true, value: args as Record<string, unknown> };
}
