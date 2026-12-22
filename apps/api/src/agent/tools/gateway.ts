// The gateway binds each logical tool call before executing local work.
// Approved results, local approval inserts and audit rows commit together.
import type { Pool } from 'pg';
import type { ToolContext, ToolOutcome } from './contracts.js';
import { reserveInvocation, reserveInvocationBatch } from './invocations/invocations.js';
import { isToolId, resolveRunToolPolicy } from './definitions.js';
import { handlers } from './handlers.js';
import { forbidden } from '../../platform/errors.js';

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
  // A frozen policy describes authority, not an executable handler.
  if (!policy || !isToolId(input.toolId)) return Promise.reject(forbidden('unregistered tool'));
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
  if (!isToolId(input.toolId) || !resolveRunToolPolicy(ctx, input.toolId))
    return Promise.reject(forbidden('unregistered tool'));
  return handlers[input.toolId](pool, ctx, input);
}
