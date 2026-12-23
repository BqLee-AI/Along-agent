import { BrowserReportSchema } from '@along/contracts';
import { analyzeOfficeCsv, OFFICE_CSV_BYTES, officeReport } from '@along/office-materials';
import type { Pool, PoolClient } from 'pg';
import { currentSkillAllows } from './skill-scope.js';
import { permitsNewInvocation } from './run-policy.js';
import { lockToolRunBinding } from '../../features/conversations/public.js';
import { isActiveOwner } from '../../features/identity/public.js';
import { stateConflict } from '../../platform/errors.js';
import {
  browserRunnerConfigured,
  postBrowserRunner,
} from '../../platform/browser-runner-client.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import {
  browserDownloadGrant,
  downloadGrantMatches,
  type BrowserDownloadGrant,
} from './browser-download-grant.js';
import type { InvocationInput, ToolContext, ToolResult } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';

const toolId = 'browser_download_public_csv';
const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '没有当前公开网页 CSV 下载权限。' },
};
const invalidInput: ToolResult = {
  status: 'denied',
  error: {
    code: 'TOOL_INPUT_INVALID',
    message: '请明确提供本条消息中的页面链接、下载链接名称和截至日期。',
  },
};
const messages: Readonly<Record<string, string>> = {
  invalid_request: '下载服务无法接受所提供的页面地址或链接名称。',
  invalid_url: '请提供有效的完整 HTTPS 页面链接。',
  request_too_large: '页面地址或链接名称超出下载服务限制。',
  page_too_large: '来源页面超出大小限制。',
  unsupported_page: '来源不是支持的公开 HTML 页面，或需要登录。',
  upstream_failed: '来源站点未能提供页面或下载文件。',
  redirect_failed: '来源站点的重定向无法完成。',
  busy: '浏览器下载服务正忙。',
  download_link_not_found: '未找到匹配的可见下载链接，请核对链接名称。',
  download_link_ambiguous: '找到多个同名下载链接，请提供能唯一匹配的链接名称或页面。',
  download_link_unsupported:
    '此控件不是受支持的下载链接。当前只能使用公开网页上的直接链接，不支持登录、表单或脚本。',
  download_cross_origin: '下载地址与页面不同源。',
  destination_not_public: '页面或下载地址无法通过公开网络访问。',
  download_too_large: '下载文件超过 1 MiB。',
  unsupported_download: '该链接未提供支持的 CSV 文件。',
  download_timeout: '下载超时。',
  download_invalid_csv: '该文件不是符合任务表规则的 UTF-8 CSV。',
  download_failed: '未能完成任务 CSV 下载。',
};

function failed(code: string): ToolResult {
  return {
    status: 'failed',
    error: { code: code.toUpperCase(), message: messages[code] ?? '未能完成任务 CSV 下载。' },
  };
}

class ByteLimitError extends Error {}

async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new ByteLimitError();
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bytes);
}

async function requestDownload(
  ctx: ToolContext,
  url: string,
  label: string,
  signal: AbortSignal,
): Promise<{ source: string; bytes: Uint8Array } | { error: string }> {
  try {
    const response = await postBrowserRunner('/download', { url, label }, signal, ctx);
    if (!response.ok) {
      if (response.status === 504) {
        await response.body?.cancel();
        return { error: 'download_timeout' };
      }
      const value: unknown = JSON.parse(
        new TextDecoder().decode(await readBounded(response, 2048)),
      );
      const code =
        value && typeof value === 'object' && 'error' in value && typeof value.error === 'string'
          ? value.error
          : '';
      return { error: Object.hasOwn(messages, code) ? code : 'download_failed' };
    }
    const source = BrowserReportSchema.shape.source_url.safeParse(
      response.headers.get('x-page-url'),
    );
    const file = BrowserReportSchema.shape.source_url.safeParse(
      response.headers.get('x-download-url'),
    );
    if (
      response.status !== 200 ||
      !source.success ||
      !file.success ||
      new URL(source.data).origin !== new URL(file.data).origin ||
      response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'text/csv'
    ) {
      await response.body?.cancel();
      return { error: 'unsupported_download' };
    }
    try {
      const bytes = await readBounded(response, OFFICE_CSV_BYTES);
      return { source: source.data, bytes };
    } catch (error) {
      if (error instanceof ByteLimitError) return { error: 'download_too_large' };
      throw error;
    }
  } catch {
    return { error: signal.aborted ? 'download_timeout' : 'download_failed' };
  }
}

export async function invokeBrowserDownload(pool: Pool, ctx: ToolContext, input: InvocationInput) {
  const configured = browserRunnerConfigured();
  const args = TOOL_INPUT_SCHEMAS.browser_download_public_csv.safeParse(input.args);
  let grant: BrowserDownloadGrant | null = null;
  let markdown: string | undefined;
  async function authorized(client: PoolClient): Promise<boolean> {
    return (
      configured &&
      !!ctx.ownership &&
      ctx.authorizationRevision === 'delegation/1' &&
      !ctx.feishuDocx &&
      ctx.allowlist.includes(toolId) &&
      !ctx.signal?.aborted &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      (await isActiveOwner(client, ctx.ownerId, { lock: 'share' })) &&
      (await permitsNewInvocation(client, ctx, toolId, input.invocationId)) &&
      (await currentSkillAllows(client, ctx, toolId))
    );
  }
  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => {
      if (!grant) return invalidInput;
      if (!configured) return denied;
      const { url, label, cutoff } = grant;
      const timeout = AbortSignal.timeout(28_000);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      // Acquire the current scope before starting I/O, then release it while the runner works.
      const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
        if (!(await authorized(client)) || signal.aborted) return null;
        return { response: requestDownload(ctx, url, label, signal) };
      });
      if (!dispatch) return denied;
      const download = await dispatch.response;
      if ('error' in download) return failed(download.error);
      try {
        const csv = new TextDecoder('utf-8', { fatal: true }).decode(download.bytes);
        if (!csv || csv.includes('\0')) return failed('download_invalid_csv');
        const analysis = analyzeOfficeCsv(csv, cutoff);
        // An indented Markdown code line records the final page URL literally.
        markdown = officeReport(
          `来源页面：\n\n    ${download.source}\n\n${analysis.markdown}`,
          '',
          '',
        );
        return {
          status: 'ok',
          result: {
            kind: toolId,
            run_id: ctx.runId,
            source_url: download.source,
            cutoff,
            total: analysis.total,
            overdue: analysis.overdue,
          },
        };
      } catch {
        return failed('download_invalid_csv');
      }
    },
    async (client, observed) => {
      if (!(await authorized(client))) return denied;
      if (observed.status !== 'ok' || observed.result.kind !== toolId) return;
      if (!markdown) throw stateConflict('browser download report missing');
      const { source_url, cutoff, total, overdue } = observed.result;
      const accepted = await client.query(
        `UPDATE browser_reports SET metadata=$3::jsonb, markdown=$4
          WHERE run_id=$1 AND invocation_id=$2 AND markdown IS NULL
            AND owner_id=$5 AND conversation_id=$6`,
        [
          ctx.runId,
          input.invocationId,
          JSON.stringify({ source_url, cutoff, total, overdue }),
          markdown,
          ctx.ownerId,
          ctx.conversationId,
        ],
      );
      if (accepted.rowCount !== 1) throw stateConflict('browser download permit missing');
      if (ctx.signal?.aborted) throw stateConflict('browser download acceptance interrupted');
    },
    authorized,
    async (client) => {
      if (!args.success || !(await authorized(client))) return;
      const source = await client.query<{ content: string; frozen_args: unknown }>(
        `SELECT m.content, r.frozen_context->'browserDownload'->'args' AS frozen_args
          FROM agent_runs r
          JOIN messages m ON m.id=r.input_message_id AND m.role='user'
            AND m.owner_id=r.owner_id AND m.conversation_id=r.conversation_id
          WHERE r.id=$1 AND r.owner_id=$2 AND r.conversation_id=$3
            AND r.frozen_context->'browserDownload'->>'input_message_id'=m.id::text
            AND r.frozen_context->'trustedExecutionContext'->>'input_message_id'=m.id::text`,
        [ctx.runId, ctx.ownerId, ctx.conversationId],
      );
      const row = source.rows[0];
      if (!row) return;
      const original = browserDownloadGrant(row.content);
      if (!original || !downloadGrantMatches(row.frozen_args, original)) return;
      // The model requests the action without reproducing the frozen URL or label.
      grant = original;
      // Commit the once-per-Run permit before contacting Chromium. A lost attempt cannot re-click.
      const permit = await client.query(
        `INSERT INTO browser_reports (run_id, invocation_id, owner_id, conversation_id)
         VALUES ($1,$2,$3,$4) ON CONFLICT (run_id) DO NOTHING`,
        [ctx.runId, input.invocationId, ctx.ownerId, ctx.conversationId],
      );
      if (permit.rowCount !== 1) return 'unknown';
    },
  );
}
