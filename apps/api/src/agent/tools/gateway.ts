// The gateway binds each logical tool call before executing local work.
// Approved results, local approval inserts and audit rows commit together.
import type { Pool } from 'pg';
import { forbidden } from '../../platform/errors.js';
import type { ToolContext, ToolOutcome } from './contracts.js';
import { findFrozenMcpTool, isToolId, resolveRunToolPolicy } from './definitions.js';
import { handlers } from './handlers.js';
import { reserveInvocation, reserveInvocationBatch } from './invocations/invocations.js';
import { invokeManagedMcpTool } from './remote-mcp/managed-call.js';

export function reserveToolInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: { callKey: string; toolId: string; args: unknown },
): Promise<{ invocationId: string }>;
export function reserveToolInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: { callKey: string; toolId: string; args: unknown },
  options: { deferOnPause: true },
): Promise<{ invocationId: string } | { pauseRequested: true }>;
export function reserveToolInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: { callKey: string; toolId: string; args: unknown },
  options?: { deferOnPause: true },
): Promise<{ invocationId: string } | { pauseRequested: true }> {
  const policy = resolveRunToolPolicy(ctx, input.toolId);
  const isManagedMcp =
    !isToolId(input.toolId) &&
    findFrozenMcpTool(ctx.mcpTools, input.toolId) !== null &&
    policy?.executionKind === 'read_only';
  // A frozen policy describes authority, not an executable handler; only built-in
  // ToolIds and exact Run-frozen read-only mcp__* bindings route to a handler.
  if (!policy || (!isToolId(input.toolId) && !isManagedMcp)) {
    return Promise.reject(forbidden('unregistered tool'));
  }
  const reservation = { ...input, executionKind: policy.executionKind };
  return options
    ? reserveInvocation(pool, ctx, reservation, options)
    : reserveInvocation(pool, ctx, reservation);
}

export async function reserveToolBatch(
  pool: Pool,
  ctx: ToolContext,
  inputs: readonly { callKey: string; toolId: string; args: unknown }[],
  options: { deferOnPause: true },
): Promise<{ invocationIds: string[] } | { pauseRequested: true }> {
  const reservations = inputs.map((input) => {
    const policy = resolveRunToolPolicy(ctx, input.toolId);
    if (!policy || !isToolId(input.toolId)) throw forbidden('unregistered tool');
    return { ...input, executionKind: policy.executionKind };
  });
  return reserveInvocationBatch(pool, ctx, reservations, options);
}

export function invokeTool(
  pool: Pool,
  ctx: ToolContext,
  input: { invocationId: string; toolId: string; args: unknown },
): Promise<ToolOutcome> {
  const policy = resolveRunToolPolicy(ctx, input.toolId);
  if (!policy) return Promise.reject(forbidden('unregistered tool'));
  if (isToolId(input.toolId)) return handlers[input.toolId](pool, ctx, input);
  if (findFrozenMcpTool(ctx.mcpTools, input.toolId) && policy.executionKind === 'read_only') {
    return invokeManagedMcpTool(pool, ctx, input);
  }
  return Promise.reject(forbidden('unregistered tool'));
}
