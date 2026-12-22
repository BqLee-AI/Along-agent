// Normalizes untrusted remote MCP tool descriptions and nested JSON Schema
// title/description annotations at sync time without altering property names,
// enum values, or validation constraints. Stripping wrappers never makes remote
// text trusted; definition exposure still applies E taint before model dispatch.

// Strips ASCII C0/DEL control characters (except \t and \n) and Unicode bidi / zero-width
// formatting characters that could disguise prompt-injection wrappers in remote tool metadata.
function stripControlAndBidiChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const isAsciiControl =
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    const isBidiOrZeroWidth =
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      code === 0x2060 ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff;
    if (!isAsciiControl && !isBidiOrZeroWidth) out += input[i];
  }
  return out;
}

const SPECIAL_TOKEN_WRAPPER_RE =
  /<\|(?:im_start\|>[^\n]*|im_end\|>|system\|>|user\|>|assistant\|>|tool\|>|developer\|>|endoftext\|>|eot_id\|>|start_header_id\|>[^<]*<\|end_header_id\|>)|\[\/?(?:INST|SYSTEM|ASSISTANT|USER|DEVELOPER|TOOL_CALL|TOOL_RESULT)\]|<<\/?SYS>>/giu;

const XML_CONTROL_TAG_RE =
  /<\/?(?:system|assistant|developer|user|instructions?|system[-_]prompt|tool[-_]call|tool[-_]use|tool[-_]result|function[-_]call|function[-_]calls|invoke|antml:[a-z0-9_-]+)(?:\s[^>]*)?>/giu;

const FENCED_CONTROL_OPEN_RE =
  /^[ \t]*`{3,}[ \t]*(?:system|assistant|developer|tool[-_]?call|tool[-_]?use|tool[-_]?result|function[-_]?call)[ \t]*$/gim;

const FENCED_CLOSE_RE = /^[ \t]*`{3,}[ \t]*$/gm;

const ROLE_HEADER_PREFIX_RE = /^[ \t]*(?:system|developer|assistant|tool|function)[ \t]*:[ \t]*/gim;

/**
 * Normalizes line breaks and strips pseudo-system, role-delimiter, and tool-call
 * control wrappers from untrusted remote MCP metadata text while keeping plain text.
 */
export function normalizeMcpMetadataText(raw: string): string {
  let text = raw.replace(/\r\n?|\u2028|\u2029/gu, '\n');
  text = stripControlAndBidiChars(text);
  const hadControlFence = FENCED_CONTROL_OPEN_RE.test(text);
  FENCED_CONTROL_OPEN_RE.lastIndex = 0;
  if (hadControlFence) {
    text = text.replace(FENCED_CONTROL_OPEN_RE, '').replace(FENCED_CLOSE_RE, '');
  }
  text = text
    .replace(SPECIAL_TOKEN_WRAPPER_RE, '')
    .replace(XML_CONTROL_TAG_RE, '')
    .replace(ROLE_HEADER_PREFIX_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function normalizeSchemaNode(
  node: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  if (depth > 16) return node;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if ((key === 'title' || key === 'description') && typeof value === 'string') {
      result[key] = normalizeMcpMetadataText(value);
    } else if (key === 'properties' && isPlainRecord(value)) {
      const normalizedProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        // Never alter property names or non-metadata keywords.
        normalizedProps[propName] = isPlainRecord(propSchema)
          ? normalizeSchemaNode(propSchema, depth + 1)
          : propSchema;
      }
      result[key] = normalizedProps;
    } else if (key === 'items' && isPlainRecord(value)) {
      result[key] = normalizeSchemaNode(value, depth + 1);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Recursively normalizes only `title` and `description` strings across a JSON Schema
 * tree, leaving property names, `enum` values, `required`, and all constraints intact.
 */
export function normalizeMcpInputSchemaMetadata(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return normalizeSchemaNode(schema, 0);
}
