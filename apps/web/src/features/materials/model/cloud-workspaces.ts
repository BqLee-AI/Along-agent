import {
  EntitlementsViewSchema,
  workspaceSummarySchema,
  type WorkspaceSummary,
} from '@along/contracts';
import { z } from 'zod';
import { ApiReadError, getEnvelope, sendEnvelope } from '@/shared/http/client';
import { MeSchema } from '@/shared/session/identity';
import { sha256HexFromFile } from './sha256';

export const MAX_WORKSPACE_FILE_BYTES = 5 * 1024 ** 3;

const workspacesPath = '/api/v1/workspaces';
const storagePath = '/api/v1/storage';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const workspaceListSchema = z.object({ items: z.array(workspaceSummarySchema) });
const storageUrlSchema = z
  .string()
  .url()
  .refine((url) => /^https?:\/\//i.test(url));
const reservationSchema = z.object({
  object_id: z.string().uuid(),
  upload_url: storageUrlSchema,
  method: z.literal('PUT'),
  headers: z.record(z.string(), z.string()),
});
const downloadSchema = z.object({ download_url: storageUrlSchema });

export interface CloudFile {
  relative_path: string;
  object_id: string;
  version_sha256: string;
  byte_size: number;
  revision: number;
}
export type UploadStage = 1 | 2 | 3;

export interface CloudWorkspaces {
  usage: { committed_bytes: number; pending_bytes: number; object_count: number };
  entitlements: z.infer<typeof EntitlementsViewSchema>;
  workspaces: WorkspaceSummary[];
  csrfToken: string | null;
}

function write<T = unknown>(
  path: string,
  method: 'POST' | 'DELETE',
  csrf: string,
  signal?: AbortSignal,
  body?: object,
) {
  signal?.throwIfAborted();
  return sendEnvelope<T>(path, { method, csrf, body, signal });
}

function filesPath(workspaceId: string) {
  return `${workspacesPath}/${encodeURIComponent(workspaceId)}/files`;
}

export function isCloudUnavailable(error: unknown): boolean {
  return error instanceof ApiReadError && (error.status === 503 || error.code === 'NOT_READY');
}

export async function readCloudWorkspaces(signal?: AbortSignal): Promise<CloudWorkspaces> {
  const [usage, entitlements, list, me] = await Promise.all([
    getEnvelope<CloudWorkspaces['usage']>(`${storagePath}/usage`, signal),
    getEnvelope('/api/v1/me/entitlements', signal).then((d) => EntitlementsViewSchema.parse(d)),
    getEnvelope(workspacesPath, signal).then((d) => workspaceListSchema.parse(d)),
    getEnvelope('/api/v1/me', signal).then((d) => MeSchema.parse(d)),
  ]);
  const workspaces = list.items.filter((item) => {
    if (item.source !== undefined) return item.source === 'cloud';
    // Older servers omit source. Only for those summaries, infer candidates from
    // the legacy shape; the files endpoint still has to confirm cloud access.
    return (
      uuid.test(item.workspace_id) &&
      item.output_directories?.length === 1 &&
      item.output_directories[0] === '' &&
      item.readable_paths.length === item.writable_paths.length &&
      item.readable_paths.every((path, index) => item.writable_paths[index] === path)
    );
  });
  return { usage, entitlements, workspaces, csrfToken: me.csrf_token };
}

export async function readCloudFiles(workspaceId: string, signal?: AbortSignal) {
  return (await getEnvelope<{ items: CloudFile[] }>(filesPath(workspaceId), signal)).items;
}

export async function createCloudWorkspace(label: string, csrf: string, signal?: AbortSignal) {
  return workspaceSummarySchema.parse(
    await write(workspacesPath, 'POST', csrf, signal, { label: label.trim() }),
  );
}

const uploadTypes: Record<string, true> = {
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
  'image/gif': true,
  'text/plain': true,
  'text/markdown': true,
  'text/csv': true,
  'application/json': true,
  'application/pdf': true,
  'application/zip': true,
  'application/octet-stream': true,
  'audio/mpeg': true,
  'audio/wav': true,
  'video/mp4': true,
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': true,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': true,
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': true,
};

export function cloudFilePathError(relativePath: string, files: readonly CloudFile[] = []) {
  const parts = relativePath.split('/');
  const filename = parts.at(-1)!;
  if (
    /[\\:\p{Cc}\p{Cs}]/u.test(relativePath) ||
    parts.some(
      (part) =>
        !part || /[. ]$/u.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
    ) ||
    /^\.along-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u.test(
      filename,
    ) ||
    filename.trim().length === 0 ||
    filename.trim().length > 255
  ) {
    return '请输入有效的相对路径，例如 文档/报告.pdf。';
  }
  if (
    files.some(
      ({ relative_path }) =>
        relative_path === relativePath ||
        relative_path.startsWith(`${relativePath}/`) ||
        relativePath.startsWith(`${relative_path}/`),
    )
  ) {
    return '此路径已存在或与已有文件冲突，请更换路径。';
  }
  return null;
}

export async function uploadCloudFile(
  workspaceId: string,
  file: File,
  csrf: string,
  onStage: (stage: UploadStage) => void,
  relativePath = file.name,
  signal?: AbortSignal,
): Promise<CloudFile> {
  const pathError = cloudFilePathError(relativePath);
  if (pathError) throw new Error(pathError);
  if (file.size > MAX_WORKSPACE_FILE_BYTES) throw new Error('工作区文件超过单文件上限。');
  onStage(1);
  const sha256 = await sha256HexFromFile(file, signal);
  signal?.throwIfAborted();
  // The storage service accepts bare MIME types and signs that exact value.
  const contentType = file.type.split(';', 1)[0].trim().toLowerCase();
  const reservation = reservationSchema.parse(
    await write(`${storagePath}/uploads`, 'POST', csrf, signal, {
      category: 'workspace_file',
      filename: relativePath.split('/').at(-1)!,
      content_type: Object.hasOwn(uploadTypes, contentType)
        ? contentType
        : 'application/octet-stream',
      byte_size: file.size,
      sha256,
    }),
  );
  signal?.throwIfAborted();
  onStage(2);
  signal?.throwIfAborted();
  const uploaded = await fetch(reservation.upload_url, {
    method: reservation.method,
    // Browsers derive the signed Content-Length from the raw File even when
    // they ignore the supplied header. FormData would change both length and hash.
    headers: reservation.headers,
    body: file,
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
  });
  signal?.throwIfAborted();
  if (!uploaded.ok) {
    throw new Error(`对象存储上传失败（${uploaded.status}）。`);
  }
  onStage(3);
  try {
    await write(`${storagePath}/uploads/${reservation.object_id}/commit`, 'POST', csrf, signal);
    // A response may already be queued when the user aborts. Never start a
    // binding after cancellation, even if the commit request resolved normally.
    signal?.throwIfAborted();
    const bound = await write<CloudFile>(filesPath(workspaceId), 'POST', csrf, signal, {
      relative_path: relativePath,
      object_id: reservation.object_id,
    });
    signal?.throwIfAborted();
    return bound;
  } catch (error) {
    // The generic storage delete can retire only committed, unbound objects.
    // This releases bytes if binding failed, without deleting a file whose
    // registration succeeded but whose response was lost. Pending reservations
    // cannot be deleted here and are reclaimed by the server after expiration.
    await write(`${storagePath}/objects/${reservation.object_id}`, 'DELETE', csrf).catch(
      () => undefined,
    );
    throw error;
  }
}

export async function downloadCloudFileUrl(objectId: string, signal?: AbortSignal) {
  return downloadSchema.parse(
    await getEnvelope(
      `${storagePath}/objects/${encodeURIComponent(objectId)}/download-url`,
      signal,
    ),
  ).download_url;
}

export async function readCloudFileText(objectId: string, signal?: AbortSignal): Promise<string> {
  const url = await downloadCloudFileUrl(objectId, signal);
  signal?.throwIfAborted();
  const response = await fetch(url, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

export function deleteCloudFile(
  workspaceId: string,
  relativePath: string,
  csrf: string,
  signal?: AbortSignal,
) {
  return write<{ relative_path: string; status: 'deleted' }>(
    `${filesPath(workspaceId)}?${new URLSearchParams({ relative_path: relativePath })}`,
    'DELETE',
    csrf,
    signal,
  );
}

export function archiveCloudWorkspace(workspaceId: string, csrf: string, signal?: AbortSignal) {
  return write<{ workspace_id: string; status: 'archived' }>(
    `${workspacesPath}/${encodeURIComponent(workspaceId)}/archive`,
    'POST',
    csrf,
    signal,
  );
}
