'use client';

import { memo, useMemo, type ReactNode } from 'react';
import {
  decodeChatMessage,
  isAllowedPageContextUrl,
  type MessageAttachmentView,
  type MessageHistoryItem,
  type PublicWebResearchReceipt,
  type RunView,
} from '@along/contracts';
import { Message } from '@lorelum/lumen-ui/pro/message';
import { Popup } from '@lorelum/lumen-ui/components/popup';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Download, FileText, Info } from 'lucide-react';
import { motion } from 'motion/react';
import { BotAvatar, UserAvatar } from '@/shared/ui/workspace-icons';
import { dockSpring, instant, useReducedContentMotion } from '@/shared/ui/content-motion';
import { modelSelectionLabel, runStatusLabel, type RunTranscript } from '../model/conversation-run';
import { messageAttachmentDownloadUrl, type StagedChatAttachment } from '../model/chat-attachments';
import { archivedReceiptMessages } from '../model/presentation';
import type { ConversationTask } from '../viewmodel/use-conversation-task';
import { AssistantMarkdown } from './assistant-markdown';
import { CopyReplyButton } from './copy-reply-button';
import { ReplyStandingTaskAction } from '@/features/standing-tasks/view/standing-task-editor-loader';
import { BrowserReplyFiles } from './browser-reply-files';
import { SandboxReplyArtifacts } from './sandbox-reply-artifacts';

const messageLayoutClass = 'flex-row items-start gap-2.5 sm:gap-3';
const avatarClass = 'size-7 sm:size-8';
const bubbleClass = 'type-body-md min-w-0 [overflow-wrap:anywhere] sm:type-body-lg';
// Avatars are top-aligned (items-start), so each bubble's sharper corner sits at the top edge
// facing its avatar (top-right for user, top-left for assistant).
const userBubbleClass = `${bubbleClass} along-user-bubble self-start! rounded-[20px]! rounded-tr-[6px]! bg-transparent! px-4! py-2.5!`;
const assistantBubbleClass = `${bubbleClass} along-assistant-bubble rounded-[20px]! rounded-tl-[6px]! px-4.5! py-3.5!`;

function formatAttachmentSize(byteSize: number): string {
  if (byteSize >= 1024 * 1024) return `${(byteSize / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(byteSize / 1024))} KB`;
}

function attachmentSubtitle(attachment: MessageAttachmentView): string {
  const parts: string[] = [
    attachment.kind.toUpperCase(),
    formatAttachmentSize(attachment.byte_size),
  ];
  if (attachment.kind === 'image' && attachment.width && attachment.height) {
    parts.push(`${attachment.width}×${attachment.height}`);
  }
  if (attachment.page_count != null) parts.push(`${attachment.page_count} 页`);
  const sheetCount = attachment.sheet_count ?? attachment.sheet_names?.length;
  if (sheetCount) parts.push(`${sheetCount} 个工作表`);
  if (attachment.row_count != null) parts.push(`${attachment.row_count} 行`);
  if (attachment.parse_status === 'no_extractable_text') parts.push('扫描件/无可提取文本');
  if (attachment.parse_status === 'failed') parts.push('解析失败');
  return parts.join(' · ');
}

function UserMessage({
  content,
  skill,
  pageContext,
  attachments,
  stagedAttachments,
  conversationId,
  messageId,
}: {
  content: string;
  skill?: MessageHistoryItem['skill'];
  pageContext?: MessageHistoryItem['page_context'];
  attachments?: readonly MessageAttachmentView[];
  stagedAttachments?: readonly StagedChatAttachment[];
  conversationId?: string;
  messageId?: string;
}) {
  const attached = decodeChatMessage(content);
  const safeUrl = pageContext && isAllowedPageContextUrl(pageContext.url) ? pageContext.url : null;
  return (
    <>
      {skill ? (
        <Badge
          variant="glass"
          className="mb-1 max-w-full whitespace-normal [overflow-wrap:anywhere]"
        >
          技能 · {skill.name} · 版本 {skill.revision}
        </Badge>
      ) : null}
      {pageContext ? (
        <div
          className="mb-2 rounded-lg border border-separator bg-background/60 px-2.5 py-1.5 text-xs"
          data-testid="message-page-context"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
            <span>{pageContext.mode === 'selection' ? '附带选中内容' : '附带当前页'}</span>
            {pageContext.truncated ? <Badge variant="glass">已截断</Badge> : null}
          </div>
          {safeUrl ? (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-0.5 block font-medium text-brand-ink underline [overflow-wrap:anywhere]"
            >
              {pageContext.title}
            </a>
          ) : (
            <p className="mt-0.5 font-medium [overflow-wrap:anywhere]">{pageContext.title}</p>
          )}
          <p className="truncate text-[11px] text-muted-foreground">{pageContext.url}</p>
        </div>
      ) : null}
      {attachments?.length ? (
        <ul
          aria-label="消息附件"
          data-testid="message-attachments"
          className="mb-2 flex flex-wrap gap-2 text-xs"
        >
          {attachments.map((att) => {
            const downloadUrl =
              conversationId && messageId
                ? messageAttachmentDownloadUrl(conversationId, messageId, att.attachment_id)
                : null;
            return (
              <li
                key={att.attachment_id}
                className="flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-separator/80 bg-background/75 p-2"
              >
                {att.kind === 'image' && downloadUrl ? (
                  <img
                    src={downloadUrl}
                    alt={att.filename}
                    loading="lazy"
                    className="size-12 shrink-0 rounded-lg border border-separator/50 object-cover"
                  />
                ) : (
                  <FileText aria-hidden="true" className="size-5 shrink-0 text-brand-ink" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="max-w-48 truncate font-medium" title={att.filename}>
                    {att.filename}
                  </p>
                  <p className="text-[11px] text-muted-foreground">{attachmentSubtitle(att)}</p>
                </div>
                {downloadUrl ? (
                  <a
                    href={downloadUrl}
                    download={att.filename}
                    aria-label={`下载 ${att.filename}`}
                    className="along-control inline-flex size-7 shrink-0 items-center justify-center rounded-full text-brand-ink hover:bg-muted"
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                  </a>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {!attachments?.length && stagedAttachments?.length ? (
        <ul aria-label="已发送附件" className="mb-2 flex flex-wrap gap-2 text-xs">
          {stagedAttachments.map((att) => (
            <li
              key={att.objectId}
              className="flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-separator/80 bg-background/75 p-2"
            >
              {att.kind === 'image' && att.previewUrl ? (
                <img
                  src={att.previewUrl}
                  alt={att.filename}
                  className="size-12 shrink-0 rounded-lg border border-separator/50 object-cover"
                />
              ) : (
                <FileText aria-hidden="true" className="size-5 shrink-0 text-brand-ink" />
              )}
              <div className="min-w-0">
                <p className="max-w-48 truncate font-medium" title={att.filename}>
                  {att.filename}
                </p>
                <p className="text-[11px] uppercase text-muted-foreground">
                  {att.kind} · {formatAttachmentSize(att.byteSize)}
                </p>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {attached?.files_to_analyze_as_data.length ? (
        <ul aria-label="附件" className="mb-1 space-y-1 text-xs">
          {attached.files_to_analyze_as_data.map((file, index) => (
            <li key={index}>
              <details className="along-disclosure">
                <summary className="along-control cursor-pointer hover:text-foreground">
                  {file.name}
                </summary>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {file.text}
                </pre>
              </details>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        {attached?.instruction ?? content}
      </p>
    </>
  );
}

type ReplyRun = Pick<RunView, 'status' | 'model_selection'> &
  Partial<Pick<RunView, 'workspace' | 'workspaces'>>;
type WechatDelivery = NonNullable<RunView['wechat_delivery']>;
type ReplyFacts = Pick<RunTranscript, 'goal_result' | 'usage'>;

function FrozenScopePaths({ title, paths }: { title: string; paths: readonly string[] }) {
  return (
    <div className="space-y-0.5">
      <p className="font-medium text-foreground">
        {title}
        <span className="font-normal text-muted-foreground">（{paths.length} 项）</span>
      </p>
      {paths.length ? (
        <ul className="space-y-0.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
          {paths.map((path) => (
            <li key={path}>{path || '工作区根目录'}</li>
          ))}
        </ul>
      ) : (
        <p className="text-[11px] text-muted-foreground">无</p>
      )}
    </div>
  );
}

const wechatDeliveryLabels = {
  pending: '已接收本次微信委托，可以关闭网页。',
  unbound: '未绑定微信，本次结果仅保存在对话中。',
  sending: '正在向微信提交本次结果。',
  accepted: '微信已受理本次结果。',
  failed: '微信投递失败，可在对话中查看结果。',
  unknown: '微信投递结果未知，不会自动重发。',
  skipped: '本次结果未发送到微信。',
} satisfies Record<WechatDelivery, string>;

export function WechatReceipt({
  runId,
  delivery,
  detached = false,
  originalText,
}: {
  runId: string;
  delivery: WechatDelivery;
  detached?: boolean;
  originalText?: string;
}) {
  return (
    <p
      role="status"
      className="text-sm leading-5 text-secondary-foreground [overflow-wrap:anywhere]"
      data-wechat-run-id={runId}
    >
      {detached ? (originalText ? `“${originalText}” · ` : `运行 ${runId} · `) : null}
      {wechatDeliveryLabels[delivery]}
    </p>
  );
}

function BrowserReportLink({ runId }: { runId: string }) {
  return (
    <p>
      <a
        href={`/api/v1/conversations/runs/${encodeURIComponent(runId)}/browser-report`}
        download="task-report.md"
        className="along-control inline-flex min-h-8 items-center text-brand-ink underline max-lg:min-h-11"
      >
        下载任务报告
      </a>
    </p>
  );
}

const goalLabels = {
  completed: '已完成',
  partial: '部分完成',
  blocked: '待补充或处理',
  cancelled: '已停止',
  unknown: '结果待核对',
} satisfies Record<NonNullable<ReplyFacts['goal_result']>['status'], string>;

const outcomeLabels = {
  achieved: '已完成',
  not_done: '未完成',
  blocked: '受阻',
  unknown: '待核对',
} satisfies Record<NonNullable<ReplyFacts['goal_result']>['outcomes'][number]['status'], string>;

const tokenFormat = new Intl.NumberFormat('zh-CN');

const researchEvidenceLabels = {
  search_summary: '搜索摘要',
  page_read: '取得网页正文',
  page_excerpt: '取得网页节选',
} satisfies Record<PublicWebResearchReceipt['sources'][number]['evidence'], string>;

export function PublicWebResearch({ receipt }: { receipt: PublicWebResearchReceipt }) {
  const unconfirmedSearches =
    receipt.search_attempts - receipt.searches_completed - receipt.searches_failed;
  const unconfirmedReads = receipt.read_attempts - receipt.pages_read - receipt.page_reads_failed;
  const incomplete = [
    receipt.searches_failed > 0 && `搜索失败 ${receipt.searches_failed} 次`,
    unconfirmedSearches > 0 && `搜索结果待确认 ${unconfirmedSearches} 次`,
    receipt.page_reads_failed > 0 && `网页读取失败 ${receipt.page_reads_failed} 页`,
    unconfirmedReads > 0 && `网页读取结果待确认 ${unconfirmedReads} 页`,
  ].filter(Boolean);
  return (
    <div
      className="min-w-0 rounded-lg border border-separator px-3 py-2 text-sm"
      data-testid="public-web-research"
    >
      <p className="font-medium">DeepSeek 公开网页研究</p>
      <p className="text-secondary-foreground tabular-nums">
        已记录搜索尝试 {receipt.search_attempts} 次 · 取得 {receipt.pages_read} 页正文或节选
      </p>
      {incomplete.length ? (
        <p className="text-secondary-foreground">{incomplete.join(' · ')}</p>
      ) : null}
      {receipt.sources.length ? (
        <details className="mt-1">
          <summary className="along-control min-h-8 cursor-pointer content-center text-brand-ink max-lg:min-h-11">
            查看实际来源（{receipt.sources.length}）
          </summary>
          <ul className="space-y-2 border-t border-separator pt-2" aria-label="公开网页研究来源">
            {receipt.sources.map((source, index) => (
              <li key={`${source.url}:${index}`} className="[overflow-wrap:anywhere]">
                <a
                  className="along-control inline-block min-h-6 text-brand-ink underline"
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {source.title || source.url}
                </a>
                <span className="ml-2 text-secondary-foreground">
                  {researchEvidenceLabels[source.evidence]}
                </span>
                {source.evidence === 'search_summary' && source.snippet ? (
                  <p className="text-secondary-foreground">{source.snippet}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function ReplyActions({
  text,
  run,
  facts,
  feedback = false,
  children,
}: {
  text: string;
  run?: ReplyRun | null;
  facts?: ReplyFacts;
  feedback?: boolean;
  children?: ReactNode;
}) {
  const goal = facts?.goal_result;
  const usage = facts?.usage;
  const tokens = usage?.tokens;
  const completed = goal?.outcomes.filter((outcome) => outcome.status === 'achieved').length;
  return (
    <div
      className={`along-hover-actions along-reply-actions-pill inline-flex w-fit flex-wrap items-center gap-0.5 rounded-full p-0.5${feedback ? ' along-feedback' : ''}`}
    >
      <CopyReplyButton text={text} />
      {run ? (
        <Popup>
          <Popup.Trigger
            type="button"
            aria-label="本次运行信息"
            className="along-control inline-flex size-7.5 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted/85 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:size-11"
          >
            <Info className="size-3.5" aria-hidden="true" />
          </Popup.Trigger>
          <Popup.Content
            material="panel"
            className="w-80 max-w-[calc(100vw-2rem)] max-h-[min(70dvh,420px)] overflow-y-auto wrap-anywhere text-xs"
            side="bottom"
            align="start"
          >
            <div className="space-y-2.5 text-left">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-foreground">任务结果</span>
                <span className="text-foreground">
                  {goal
                    ? goalLabels[goal.status]
                    : run.status === 'done'
                      ? '未记录任务结果'
                      : runStatusLabel[run.status]}
                </span>
              </div>
              {goal ? (
                <ul className="space-y-1.5 border-b border-separator pb-2">
                  {goal.outcomes.map((outcome, index) => (
                    <li key={index} className="space-y-0.5">
                      <p className="break-words text-foreground">
                        <span className="text-muted-foreground">
                          {outcomeLabels[outcome.status]} ·{' '}
                        </span>
                        {outcome.description}
                      </p>
                      {outcome.receipt_refs.length ? (
                        <p className="font-mono text-[11px] text-muted-foreground">
                          已接受回执：{outcome.receipt_refs.join('、')}
                        </p>
                      ) : null}
                    </li>
                  ))}
                  {goal.outcomes.length > 1 ? (
                    <li className="text-muted-foreground">
                      {completed}/{goal.outcomes.length} 项完成
                    </li>
                  ) : null}
                </ul>
              ) : null}
              {run.workspace || run.workspaces?.length ? (
                <details className="along-disclosure border-b border-separator pb-2">
                  <summary className="cursor-pointer font-medium text-foreground">
                    冻结资料范围
                  </summary>
                  <div className="mt-2 space-y-2.5">
                    {run.workspace ? (
                      <div className="space-y-1.5">
                        <p className="font-medium text-foreground">{run.workspace.label}</p>
                        <FrozenScopePaths title="可读取" paths={run.workspace.readable_paths} />
                        <FrozenScopePaths title="可修改" paths={run.workspace.writable_paths} />
                        <p className="text-[11px] text-muted-foreground">
                          仅操作登记的受管文件；若为副本，不直接修改未登记原件。此摘要不会重新授权或扩大原运行范围。
                        </p>
                      </div>
                    ) : null}
                    {run.workspaces?.map((workspace) => (
                      <div className="space-y-1.5" key={workspace.workspace_id}>
                        <p className="font-medium text-foreground">
                          {workspace.label} · {workspace.workspace_id}
                        </p>
                        <FrozenScopePaths title="可读取" paths={workspace.readable_paths} />
                        <FrozenScopePaths title="可修改" paths={workspace.writable_paths} />
                        {workspace.output_directories?.length ? (
                          <>
                            <FrozenScopePaths
                              title="可创建文件的目录"
                              paths={workspace.output_directories}
                            />
                            <p className="text-[11px] text-muted-foreground">
                              仅可创建新文件，不可覆盖已有名称或创建目录。
                            </p>
                          </>
                        ) : null}
                        <p className="text-[11px] text-muted-foreground">
                          此摘要是本次运行冻结的范围，不会重新授权或扩大权限。
                        </p>
                      </div>
                    ))}
                  </div>
                </details>
              ) : null}
              <dl className="space-y-1">
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Token 用量</dt>
                  <dd className="tabular-nums text-foreground">
                    {tokens == null ? '未记录' : tokenFormat.format(tokens)}
                  </dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">模型费用</dt>
                  <dd className="text-foreground">未提供</dd>
                </div>
              </dl>
              <p className="border-t border-separator pt-2 text-muted-foreground">
                {modelSelectionLabel(run.model_selection)}
              </p>
            </div>
          </Popup.Content>
        </Popup>
      ) : null}
      {children}
    </div>
  );
}

function UserBubble({
  content,
  skill,
  pageContext,
  attachments,
  stagedAttachments,
  conversationId,
  messageId,
  avatar,
}: {
  content: string;
  skill?: MessageHistoryItem['skill'];
  pageContext?: MessageHistoryItem['page_context'];
  attachments?: readonly MessageAttachmentView[];
  stagedAttachments?: readonly StagedChatAttachment[];
  conversationId?: string;
  messageId?: string;
  avatar?: string | null;
}) {
  return (
    <Message from="user" className={`${messageLayoutClass} justify-end`} data-message-role="user">
      <Message.Content variant="bubble" className={userBubbleClass}>
        <UserMessage
          content={content}
          skill={skill}
          pageContext={pageContext}
          attachments={attachments}
          stagedAttachments={stagedAttachments}
          conversationId={conversationId}
          messageId={messageId}
        />
      </Message.Content>
      <UserAvatar avatar={avatar} className={avatarClass} />
    </Message>
  );
}

function AssistantReply({
  botId,
  avatar,
  busy,
  children,
  actions,
  receipt,
}: {
  botId: string;
  avatar?: string;
  busy?: boolean;
  children: ReactNode;
  actions?: ReactNode;
  receipt?: ReactNode;
}) {
  return (
    <Message
      from="assistant"
      className={`group/reply ${messageLayoutClass}`}
      data-message-role="assistant"
      aria-busy={busy}
    >
      <div className={busy ? 'along-avatar-live shrink-0' : 'shrink-0'}>
        <BotAvatar id={botId} avatar={avatar} className={avatarClass} />
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        <Message.Content variant="bubble" className={assistantBubbleClass}>
          {children}
        </Message.Content>
        {receipt}
        {actions}
      </div>
    </Message>
  );
}

export const MessageRow = memo(function MessageRow({
  message,
  conversationId,
  standingConversationId,
  botId,
  botAvatar,
  userAvatar,
  run,
  facts,
  receipt,
  research,
  reportRunId,
  browserFileRunId,
}: {
  message: MessageHistoryItem;
  conversationId?: string;
  standingConversationId?: string;
  botId: string;
  botAvatar?: string;
  userAvatar?: string | null;
  run?: ReplyRun | null;
  facts?: ReplyFacts;
  receipt?: ReactNode;
  research?: PublicWebResearchReceipt;
  reportRunId?: string;
  browserFileRunId?: string;
}) {
  return (
    <li className="min-w-0">
      {message.role === 'user' ? (
        <>
          <UserBubble
            content={message.content}
            skill={message.skill}
            pageContext={message.page_context}
            attachments={message.attachments}
            conversationId={conversationId ?? standingConversationId}
            messageId={message.message_id}
            avatar={userAvatar}
          />
          {receipt ? <div className="mt-2 space-y-1 text-right">{receipt}</div> : null}
        </>
      ) : (
        <AssistantReply
          botId={botId}
          avatar={botAvatar}
          receipt={receipt}
          actions={
            <ReplyActions text={message.content} run={run} facts={facts}>
              {standingConversationId &&
              (message.reply_run_id || message.source_run_id) &&
              message.content.trim() ? (
                <ReplyStandingTaskAction
                  conversationId={standingConversationId}
                  messageId={message.message_id}
                  compact
                />
              ) : null}
            </ReplyActions>
          }
        >
          <AssistantMarkdown text={message.content} />
          {reportRunId ? <BrowserReportLink runId={reportRunId} /> : null}
          {browserFileRunId ? (
            <BrowserReplyFiles key={browserFileRunId} runId={browserFileRunId} />
          ) : null}
          {message.reply_run_id ? (
            <SandboxReplyArtifacts
              key={`sandbox:${message.reply_run_id}`}
              runId={message.reply_run_id}
            />
          ) : null}
          {research ? <PublicWebResearch receipt={research} /> : null}
        </AssistantReply>
      )}
    </li>
  );
});

export function StreamingMessage({
  botId,
  botAvatar,
  userAvatar,
  original,
  skill,
  stagedAttachments,
  text,
  streaming,
  answerFinal = false,
  run,
  facts,
  receipt,
  research,
  reportRunId,
  browserFileRunId,
  sandboxRunId,
}: {
  botId: string;
  botAvatar?: string;
  userAvatar?: string | null;
  original: string | null;
  skill?: MessageHistoryItem['skill'];
  stagedAttachments?: readonly StagedChatAttachment[];
  text: string;
  streaming: boolean;
  /** A saved goal answer is durable; it is no longer a partial stream. */
  answerFinal?: boolean;
  run?: ReplyRun | null;
  facts?: ReplyFacts;
  receipt?: ReactNode;
  research?: PublicWebResearchReceipt;
  reportRunId?: string;
  browserFileRunId?: string;
  sandboxRunId?: string;
}) {
  const reduced = useReducedContentMotion();
  return (
    <section id="run-reply" className="min-w-0 space-y-6" aria-label="当前回复">
      {original !== null ? (
        <motion.div
          initial={reduced ? false : { opacity: 0, y: 10, scale: 0.985 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={reduced ? instant : dockSpring}
        >
          <UserBubble
            content={original}
            skill={skill}
            stagedAttachments={stagedAttachments}
            avatar={userAvatar}
          />
        </motion.div>
      ) : null}
      <motion.div
        initial={reduced ? false : { opacity: 0, y: 10, scale: 0.988 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={reduced ? instant : dockSpring}
      >
        <AssistantReply
          botId={botId}
          avatar={botAvatar}
          busy={streaming}
          receipt={receipt}
          actions={
            !streaming && text ? (
              <ReplyActions text={text} run={run} facts={facts} feedback={original !== null} />
            ) : null
          }
        >
          {text ? <AssistantMarkdown text={text} streaming={streaming && !answerFinal} /> : null}
          {reportRunId ? <BrowserReportLink runId={reportRunId} /> : null}
          {browserFileRunId ? (
            <BrowserReplyFiles key={browserFileRunId} runId={browserFileRunId} />
          ) : null}
          {!streaming && sandboxRunId ? (
            <SandboxReplyArtifacts key={`sandbox:${sandboxRunId}`} runId={sandboxRunId} />
          ) : null}
          {streaming ? (
            <p
              role="status"
              className={`along-feedback flex items-center gap-2.5 ${text ? 'mt-2' : 'py-1'} text-[13px] text-muted-foreground`}
              data-testid="reply-waiting"
            >
              {text ? (
                <>
                  <span className="along-stream-caret" aria-hidden="true" />
                  <span className="sr-only">正在回复…</span>
                </>
              ) : (
                <>
                  <span className="along-thinking-bars" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="along-shimmer-text font-medium">正在思考…</span>
                </>
              )}
            </p>
          ) : !text && !reportRunId && !browserFileRunId ? (
            <p className="text-sm leading-[22px] text-secondary-foreground">
              尚未收到回复，请核对运行状态。
            </p>
          ) : null}
          {!streaming && research ? <PublicWebResearch receipt={research} /> : null}
        </AssistantReply>
      </motion.div>
    </section>
  );
}

export function ConversationReplies({
  task,
  conversationId,
  replyRuns,
  standingConversationId,
  botId,
  botAvatar,
  userAvatar,
}: {
  task: Pick<
    ConversationTask,
    | 'messages'
    | 'runs'
    | 'runScopes'
    | 'run'
    | 'selected'
    | 'transcript'
    | 'liveReply'
    | 'liveOriginal'
    | 'liveSkill'
    | 'streaming'
    | 'reading'
    | 'wechatReceipts'
  > &
    Partial<Pick<ConversationTask, 'liveAttachments'>>;
  conversationId?: string;
  replyRuns: ReadonlyMap<string, string>;
  standingConversationId?: string;
  botId: string;
  botAvatar?: string;
  userAvatar?: string | null;
}) {
  const { selected } = task;
  const currentRun = task.run?.run_id === selected?.runId ? task.run : null;
  const runsById = useMemo(() => new Map(task.runs.map((run) => [run.run_id, run])), [task.runs]);
  const archivedReceipts = useMemo(() => archivedReceiptMessages(task.messages), [task.messages]);
  const userMessages = useMemo(
    () =>
      new Set(
        task.messages
          .filter((message) => message.role === 'user')
          .map((message) => message.message_id),
      ),
    [task.messages],
  );
  const receiptsByMessage = new Map<string, ReactNode[]>();
  const detachedReceipts: ReactNode[] = [];
  let liveReceipt: ReactNode = null;
  for (const [id, delivery] of task.wechatReceipts) {
    const history = runsById.get(id);
    const original = history?.original.state === 'available' ? history.original.message : null;
    // Public replies may not carry a source ID. Use the frozen original message
    // identity for these turns so identical answers never swap their receipts.
    const messageId =
      archivedReceipts.get(id) ??
      (original && userMessages.has(original.message_id) ? original.message_id : null);
    if (messageId) {
      const receipt = <WechatReceipt key={id} runId={id} delivery={delivery} />;
      const placements = receiptsByMessage.get(messageId);
      if (placements) placements.push(receipt);
      else receiptsByMessage.set(messageId, [receipt]);
    } else if (task.liveReply && selected?.runId === id) {
      liveReceipt = <WechatReceipt key={id} runId={id} delivery={delivery} />;
    } else {
      const content = original?.content;
      const instruction = content
        ? (decodeChatMessage(content)?.instruction ?? content).trim()
        : '';
      const originalText = instruction.length > 64 ? `${instruction.slice(0, 64)}…` : instruction;
      detachedReceipts.push(
        <WechatReceipt
          key={id}
          runId={id}
          delivery={delivery}
          originalText={originalText}
          detached
        />,
      );
    }
  }
  // Only a saved report can add a download link. The reply-to-run association
  // keeps each attachment with its own answer when the conversation is reopened.
  const reportsByRun = new Map(
    task.runs.flatMap((run) => (run.browser_report ? [[run.run_id, run.browser_report]] : [])),
  );
  if (currentRun?.browser_report) reportsByRun.set(currentRun.run_id, currentRun.browser_report);
  const browserFileRuns = new Set(
    task.runs
      .filter((run) => run.browser_use && ['done', 'failed', 'cancelled'].includes(run.status))
      .map((run) => run.run_id),
  );
  if (currentRun?.browser_use && ['done', 'failed', 'cancelled'].includes(currentRun.status))
    browserFileRuns.add(currentRun.run_id);
  const browserReplyMessages = new Map<string, string>();
  for (const [messageId, runId] of replyRuns) {
    if (browserFileRuns.has(runId)) browserReplyMessages.set(runId, messageId);
  }
  const liveBrowserFileId =
    task.liveReply &&
    selected &&
    browserFileRuns.has(selected.runId) &&
    !browserReplyMessages.has(selected.runId)
      ? selected.runId
      : undefined;
  const archivedReportMessages = new Map<string, string>();
  for (const [messageId, runId] of replyRuns) {
    if (reportsByRun.has(runId)) archivedReportMessages.set(runId, messageId);
  }
  const liveReportId =
    task.liveReply &&
    selected &&
    reportsByRun.has(selected.runId) &&
    !archivedReportMessages.has(selected.runId)
      ? selected.runId
      : undefined;
  const liveReport = liveReportId ? reportsByRun.get(liveReportId) : undefined;
  const transcript = selected ? task.transcript.get(selected.runId) : null;
  const goalResult = currentRun?.goal_result ?? transcript?.goal_result;
  const replyText = goalResult ? goalResult.answer : transcript?.text;
  const reportSummary = (report: NonNullable<RunView['browser_report']>) =>
    `截至 ${report.cutoff}，共 ${report.total} 项任务，其中 ${report.overdue} 项逾期。`;

  return (
    <>
      {task.messages.length ? (
        <ol className="space-y-6" data-testid="chat-messages">
          {task.messages.map((message) => {
            const runId = replyRuns.get(message.message_id);
            const baseRun = runId
              ? currentRun?.run_id === runId
                ? currentRun
                : runsById.get(runId)
              : undefined;
            const scope = runId ? task.runScopes?.get(runId) : undefined;
            const run =
              baseRun &&
              scope &&
              !('workspace' in baseRun && (baseRun.workspace || baseRun.workspaces?.length))
                ? { ...baseRun, ...scope }
                : baseRun;
            return (
              <MessageRow
                key={message.message_id}
                message={message}
                conversationId={conversationId}
                standingConversationId={standingConversationId}
                botId={botId}
                botAvatar={message.role === 'assistant' ? botAvatar : undefined}
                userAvatar={message.role === 'user' ? userAvatar : undefined}
                run={run}
                facts={runId ? task.transcript.get(runId) : undefined}
                receipt={receiptsByMessage.get(message.message_id)}
                research={runId ? runsById.get(runId)?.public_web_research : undefined}
                browserFileRunId={
                  runId && browserReplyMessages.get(runId) === message.message_id
                    ? runId
                    : undefined
                }
                reportRunId={
                  runId && archivedReportMessages.get(runId) === message.message_id
                    ? runId
                    : undefined
                }
              />
            );
          })}
        </ol>
      ) : null}
      {task.reading && !task.messages.length ? (
        <p
          role="status"
          className="along-feedback text-sm leading-[22px] text-secondary-foreground"
        >
          正在读取会话…
        </p>
      ) : null}
      {task.liveReply ? (
        <StreamingMessage
          botId={botId}
          botAvatar={botAvatar}
          userAvatar={userAvatar}
          run={currentRun ?? (selected ? runsById.get(selected.runId) : undefined)}
          facts={transcript ?? undefined}
          original={task.liveOriginal}
          skill={task.liveSkill ?? undefined}
          stagedAttachments={task.liveAttachments}
          text={replyText || (liveReport ? reportSummary(liveReport) : '')}
          streaming={task.streaming}
          answerFinal={Boolean(goalResult)}
          receipt={liveReceipt}
          research={selected ? runsById.get(selected.runId)?.public_web_research : undefined}
          reportRunId={liveReportId}
          browserFileRunId={liveBrowserFileId}
          sandboxRunId={selected?.runId}
        />
      ) : null}
      {detachedReceipts}
      {[...browserFileRuns]
        .filter((id) => id !== liveBrowserFileId && !browserReplyMessages.has(id))
        .map((id) => (
          <BrowserReplyFiles
            key={id}
            runId={id}
            wrap={(files) => (
              <AssistantReply botId={botId} avatar={botAvatar}>
                {files}
              </AssistantReply>
            )}
          />
        ))}
      {[...reportsByRun]
        .filter(([runId]) => runId !== liveReportId && !archivedReportMessages.has(runId))
        .map(([runId, report]) => (
          <AssistantReply key={runId} botId={botId} avatar={botAvatar}>
            <p>{reportSummary(report)}</p>
            <BrowserReportLink runId={runId} />
          </AssistantReply>
        ))}
    </>
  );
}
