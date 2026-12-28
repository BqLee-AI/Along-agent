import { z } from 'zod';

type JsonSchema = Record<string, unknown>;

export interface ZodToJsonSchemaOptions {
  /** Merge a top-level union/discriminatedUnion of object schemas into one flat object schema. */
  flattenUnion?: boolean;
  /** Also flatten nested array item unions (e.g. browser_use.actions, desktop_use.steps). */
  flattenNestedArrayUnions?: boolean;
  /** Override top-level `required` keys (e.g. prompting models to supply optional-for-compat fields). */
  requiredOverride?: readonly string[];
  /** Merge extra JSON Schema metadata (e.g. description, uniqueItems) onto matching property keys. */
  propertyOverrides?: Readonly<Record<string, JsonSchema>>;
}

function unwrapPassthrough(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current = schema;
  for (;;) {
    const def = current._def as {
      typeName?: string;
      schema?: z.ZodTypeAny;
      innerType?: z.ZodTypeAny;
      type?: z.ZodTypeAny;
    };
    if (def.typeName === z.ZodFirstPartyTypeKind.ZodEffects && def.schema) {
      current = def.schema;
    } else if (def.typeName === z.ZodFirstPartyTypeKind.ZodReadonly && def.innerType) {
      current = def.innerType;
    } else if (def.typeName === z.ZodFirstPartyTypeKind.ZodBranded && def.type) {
      current = def.type;
    } else {
      return current;
    }
  }
}

function unwrapOptional(schema: z.ZodTypeAny): { inner: z.ZodTypeAny; optional: boolean } {
  let current = schema;
  let optional = false;
  for (;;) {
    current = unwrapPassthrough(current);
    const def = current._def as { typeName?: string; innerType?: z.ZodTypeAny };
    if (
      (def.typeName === z.ZodFirstPartyTypeKind.ZodOptional ||
        def.typeName === z.ZodFirstPartyTypeKind.ZodDefault) &&
      def.innerType
    ) {
      optional = true;
      current = def.innerType;
    } else {
      return { inner: current, optional };
    }
  }
}

function extractEnumValues(schema: JsonSchema): unknown[] | null {
  if ('const' in schema) return [schema.const];
  if (Array.isArray(schema.enum)) return schema.enum;
  return null;
}

function mergePropertySchemas(existing: JsonSchema, incoming: JsonSchema): JsonSchema {
  const left = extractEnumValues(existing);
  const right = extractEnumValues(incoming);
  if (left && right) {
    const merged: unknown[] = [];
    for (const value of [...left, ...right]) {
      if (!merged.includes(value)) merged.push(value);
    }
    return merged.length === 1 ? { const: merged[0] } : { enum: merged };
  }
  return existing;
}

function convertObject(
  schema: z.ZodObject<z.ZodRawShape>,
  options: ZodToJsonSchemaOptions,
  isTopLevel: boolean,
): JsonSchema {
  const shape = schema._def.shape();
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(shape)) {
    const { inner, optional } = unwrapOptional(field);
    const converted = convertNode(inner, options, false);
    const override = options.propertyOverrides?.[key];
    properties[key] = override ? { ...converted, ...override } : converted;
    if (!optional) required.push(key);
  }
  return {
    type: 'object',
    properties,
    required: isTopLevel && options.requiredOverride ? [...options.requiredOverride] : required,
    additionalProperties: false,
  };
}

function convertFlatUnion(
  branches: readonly z.ZodTypeAny[],
  options: ZodToJsonSchemaOptions,
  isTopLevel: boolean,
): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  let commonRequired: string[] | null = null;
  for (const rawBranch of branches) {
    const branch = unwrapPassthrough(rawBranch);
    if (!(branch instanceof z.ZodObject)) {
      throw new Error('flattenUnion requires every union branch to be a ZodObject');
    }
    const converted = convertObject(branch, options, false);
    const branchProps = converted.properties as Record<string, JsonSchema>;
    const branchRequired = new Set(converted.required as string[]);
    for (const [key, prop] of Object.entries(branchProps)) {
      properties[key] = key in properties ? mergePropertySchemas(properties[key]!, prop) : prop;
    }
    commonRequired =
      commonRequired === null
        ? [...branchRequired]
        : commonRequired.filter((key) => branchRequired.has(key));
  }
  return {
    type: 'object',
    properties,
    required:
      isTopLevel && options.requiredOverride
        ? [...options.requiredOverride]
        : (commonRequired ?? []),
    additionalProperties: false,
  };
}

function convertNode(
  raw: z.ZodTypeAny,
  options: ZodToJsonSchemaOptions,
  isTopLevel: boolean,
): JsonSchema {
  const schema = unwrapPassthrough(raw);
  const def = schema._def as Record<string, unknown>;
  const typeName = def.typeName as string | undefined;

  if (
    typeName === z.ZodFirstPartyTypeKind.ZodOptional ||
    typeName === z.ZodFirstPartyTypeKind.ZodDefault
  ) {
    return convertNode(def.innerType as z.ZodTypeAny, options, isTopLevel);
  }

  if (typeName === z.ZodFirstPartyTypeKind.ZodNullable) {
    const inner = convertNode(def.innerType as z.ZodTypeAny, options, false);
    const result: JsonSchema = { ...inner };
    if (typeof inner.type === 'string') {
      result.type = [inner.type, 'null'];
    } else if (Array.isArray(inner.type)) {
      result.type = inner.type.includes('null') ? inner.type : [...inner.type, 'null'];
    } else if (Array.isArray(inner.enum)) {
      const firstType = typeof inner.enum[0];
      if (firstType === 'string' || firstType === 'number' || firstType === 'boolean') {
        result.type = [firstType, 'null'];
      }
    }
    if (Array.isArray(inner.enum) && !inner.enum.includes(null)) {
      result.enum = [...inner.enum, null];
    }
    return result;
  }

  if (schema instanceof z.ZodString) {
    const out: JsonSchema = { type: 'string' };
    for (const check of schema._def.checks) {
      switch (check.kind) {
        case 'min':
          out.minLength =
            typeof out.minLength === 'number' ? Math.max(out.minLength, check.value) : check.value;
          break;
        case 'max':
          out.maxLength =
            typeof out.maxLength === 'number' ? Math.min(out.maxLength, check.value) : check.value;
          break;
        case 'length':
          out.minLength = check.value;
          out.maxLength = check.value;
          break;
        case 'uuid':
          out.format = 'uuid';
          break;
        case 'date':
          out.format = 'date';
          break;
        case 'datetime':
          out.format = 'date-time';
          break;
        case 'regex':
          out.pattern = check.regex.source;
          break;
        case 'startsWith':
          out.minLength =
            typeof out.minLength === 'number'
              ? Math.max(out.minLength, check.value.length)
              : check.value.length;
          break;
        default:
          break;
      }
    }
    return out;
  }

  if (schema instanceof z.ZodNumber) {
    const isInt = schema._def.checks.some((check) => check.kind === 'int');
    const out: JsonSchema = { type: isInt ? 'integer' : 'number' };
    for (const check of schema._def.checks) {
      if (check.kind === 'min') {
        if (check.inclusive) {
          out.minimum =
            typeof out.minimum === 'number' ? Math.max(out.minimum, check.value) : check.value;
        } else if (isInt) {
          const bound = Math.floor(check.value) + 1;
          out.minimum = typeof out.minimum === 'number' ? Math.max(out.minimum, bound) : bound;
        } else {
          out.exclusiveMinimum = check.value;
        }
      } else if (check.kind === 'max') {
        if (check.inclusive) {
          out.maximum =
            typeof out.maximum === 'number' ? Math.min(out.maximum, check.value) : check.value;
        } else if (isInt) {
          const bound = Math.ceil(check.value) - 1;
          out.maximum = typeof out.maximum === 'number' ? Math.min(out.maximum, bound) : bound;
        } else {
          out.exclusiveMaximum = check.value;
        }
      }
    }
    return out;
  }

  if (schema instanceof z.ZodBoolean) {
    return { type: 'boolean' };
  }

  if (schema instanceof z.ZodLiteral) {
    return { const: schema._def.value };
  }

  if (schema instanceof z.ZodEnum) {
    return { enum: [...schema._def.values] };
  }

  if (schema instanceof z.ZodArray) {
    const itemSchema = unwrapPassthrough(schema._def.type);
    const itemIsUnion =
      itemSchema instanceof z.ZodUnion || itemSchema instanceof z.ZodDiscriminatedUnion;
    const items =
      options.flattenNestedArrayUnions && itemIsUnion
        ? convertFlatUnion(itemSchema._def.options as readonly z.ZodTypeAny[], options, false)
        : convertNode(itemSchema, options, false);
    const out: JsonSchema = { type: 'array', items };
    if (schema._def.exactLength !== null) {
      out.minItems = schema._def.exactLength.value;
      out.maxItems = schema._def.exactLength.value;
    } else {
      if (schema._def.minLength !== null) out.minItems = schema._def.minLength.value;
      if (schema._def.maxLength !== null) out.maxItems = schema._def.maxLength.value;
    }
    return out;
  }

  if (schema instanceof z.ZodObject) {
    return convertObject(schema, options, isTopLevel);
  }

  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    const branches = schema._def.options as readonly z.ZodTypeAny[];
    if (isTopLevel && options.flattenUnion) {
      return convertFlatUnion(branches, options, true);
    }
    const oneOf = branches.map((branch) => convertNode(branch, options, false));
    if (isTopLevel && oneOf.every((branch) => branch.type === 'object')) {
      return { type: 'object', oneOf };
    }
    return { oneOf };
  }

  throw new Error(
    `Unsupported Zod type in tool catalog schema conversion: ${typeName ?? 'unknown'}`,
  );
}

/** Deterministically derive model-facing JSON Schema from a gateway Zod input schema. */
export function zodToJsonSchema(
  schema: z.ZodTypeAny,
  options: ZodToJsonSchemaOptions = {},
): JsonSchema {
  return convertNode(schema, options, true);
}
