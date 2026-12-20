import { z } from 'zod';
import { workspaceSummarySchema } from '@along/contracts';
export const WorkspacesSchema = z.object({ items: z.array(workspaceSummarySchema) });
const plainText = z.string().refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value));
export const CloudWorkspaceInput = z
  .object({ label: z.string().trim().min(1).max(200).pipe(plainText) })
  .strict();
const path = z.string().min(1).pipe(plainText);
export const CloudFileInput = z.union([
  z.object({ relative_path: path, content: z.string() }).strict(),
  z.object({ relative_path: path, object_id: z.string().uuid() }).strict(),
]);
export const CloudFileSchema = z.object({
  relative_path: path,
  object_id: z.string().uuid(),
  version_sha256: z.string(),
  byte_size: z.number().int().nonnegative(),
  revision: z.number().int().positive(),
});
export const CloudFilesSchema = z.object({ items: z.array(CloudFileSchema) });
export const CloudDeletedFileSchema = z.object({
  relative_path: path,
  status: z.literal('deleted'),
});
export const CloudArchivedWorkspaceSchema = z.object({
  workspace_id: z.string().uuid(),
  status: z.literal('archived'),
});
