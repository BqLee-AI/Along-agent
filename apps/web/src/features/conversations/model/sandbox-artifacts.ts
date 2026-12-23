import type { SandboxArtifactView } from '@along/contracts';

export function sandboxArtifactDownloadUrl(runId: string, artifactId: string): string {
  return `/api/v1/conversations/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}`;
}

export async function readRunSandboxArtifacts(
  runId: string,
  signal: AbortSignal,
): Promise<SandboxArtifactView[]> {
  const res = await fetch(`/api/v1/conversations/runs/${encodeURIComponent(runId)}/artifacts`, {
    credentials: 'same-origin',
    signal,
  });
  if (!res.ok) throw new Error('artifact list failed');
  const body = (await res.json()) as { data?: { items?: SandboxArtifactView[] } };
  return Array.isArray(body?.data?.items) ? body.data.items : [];
}
