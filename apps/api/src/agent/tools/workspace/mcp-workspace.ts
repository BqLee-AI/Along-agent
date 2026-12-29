import { type WorkspaceResult } from '@along/contracts';
import {
  canonicalRelativePath,
  WORKSPACE_MAX_RESULT_BYTES,
  isWorkspaceOutputDirectory,
  isWorkspaceReadableDirectory,
  isWorkspaceReadablePath,
  listWorkspaceFiles,
  readWorkspaceFile,
  searchWorkspaceFiles,
  validateWorkspaceGrant,
  WorkspaceDeniedError,
} from '../../../features/workspaces/public.js';
import type { ToolContext } from '../contracts.js';
import { ToolExecutionError } from '../invocations/invocations.js';

export type WorkspaceReadTool = 'workspace_list' | 'workspace_grep' | 'workspace_read';

export async function callWorkspaceMcp(
  ctx: ToolContext,
  toolId: WorkspaceReadTool,
  args: { path: string; literal?: string },
  authorizedCreatedPaths: Array<{
    path: string;
    directory_identity: string;
    file_identity: string;
    version: string;
  }> = [],
): Promise<WorkspaceResult> {
  if (!ctx.workspaceGrant) throw new WorkspaceDeniedError();
  validateWorkspaceGrant(ctx.ownerId, ctx.workspaceGrant);
  const grant = ctx.workspaceGrant;
  canonicalRelativePath(args.path, toolId !== 'workspace_read');
  if (
    toolId === 'workspace_read'
      ? !isWorkspaceReadablePath(ctx.ownerId, grant, args.path, authorizedCreatedPaths)
      : !isWorkspaceReadableDirectory(ctx.ownerId, grant, args.path, authorizedCreatedPaths) &&
        !(toolId === 'workspace_list' && isWorkspaceOutputDirectory(grant, args.path))
  ) {
    throw new WorkspaceDeniedError();
  }
  try {
    ctx.signal?.throwIfAborted();
    let result: WorkspaceResult;
    if (toolId === 'workspace_list') {
      result = await listWorkspaceFiles(ctx.ownerId, grant, args.path, authorizedCreatedPaths);
    } else if (toolId === 'workspace_grep') {
      if (!args.literal) throw new ToolExecutionError();
      result = await searchWorkspaceFiles(
        ctx.ownerId,
        grant,
        args.path,
        args.literal,
        authorizedCreatedPaths,
      );
    } else {
      result = await readWorkspaceFile(ctx.ownerId, grant, args.path, authorizedCreatedPaths);
    }
    ctx.signal?.throwIfAborted();
    if (
      Buffer.byteLength(JSON.stringify({ status: 'ok', result }), 'utf8') >
      WORKSPACE_MAX_RESULT_BYTES
    ) {
      return { kind: 'operation_error', path: args.path, reason: 'range_too_large' };
    }
    return result;
  } catch (error) {
    if (error instanceof WorkspaceDeniedError || error instanceof ToolExecutionError) throw error;
    throw new ToolExecutionError();
  }
}
