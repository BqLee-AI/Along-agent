import { isToolId, toolDefinition } from './definitions.js';
import { canPaginateTaskList, type ToolId } from './contracts.js';
import { PaginatedListTasksInputSchema, TOOL_INPUT_SCHEMAS } from './schemas.js';

// Dynamic mappings cannot opt into concurrent execution, even when labelled read-only.
export function isParallelRead(name: string): name is ToolId {
  if (!isToolId(name)) return false;
  const policy = toolDefinition(name);
  return policy.policyClass === 'L0' && policy.parallelSafe;
}

export function validParallelRead(
  name: string,
  args: unknown,
  allowlist: readonly string[],
): boolean {
  if (!isParallelRead(name) || !allowlist.includes(name)) return false;
  const schema =
    name === 'list_tasks' && canPaginateTaskList(allowlist)
      ? PaginatedListTasksInputSchema
      : TOOL_INPUT_SCHEMAS[name];
  return schema.safeParse(args).success;
}

export function allowsParallelReads(names: Iterable<string>): boolean {
  let first: string | undefined;
  for (const name of names) {
    if (!isParallelRead(name)) continue;
    if (first && first !== name) return true;
    first = name;
  }
  return false;
}
