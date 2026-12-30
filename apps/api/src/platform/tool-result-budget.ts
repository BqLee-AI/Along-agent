// Bound the full logical tool result, before any storage encoding or encryption.
export const TOOL_RESULT_MAX_BYTES = 240_000;

export function exceedsToolResultBudget(result: object): boolean {
  return Buffer.byteLength(JSON.stringify(result), 'utf8') > TOOL_RESULT_MAX_BYTES;
}
