'use client';

import { memo, useMemo, type ReactNode } from 'react';
import {
  decodeChatMessage,
  type MessageAttachmentView,
  type MessageHistoryItem,
  type PublicWebResearchReceipt,
  type RunView,
} from '@along/contracts';
import { Message } from '@lorelum/lumen-ui/pro/message';
import { Popup } from '@lorelum/lumen-ui/components/popup';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Download, FileText, Info } from 'lucide-react';
import { BotAvatar, UserAvatar } from '@/shared/ui/workspace-icons';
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
const userBubbleClass = `${bubbleClass} along-user-bubble self-start! rounded-[20px]! rounded-tr-[6px]! px-4! py-2.5!`;
const assistantBubbleClass = `${bubbleClass} along-assistant-bubble rounded-[20px]! rounded-tl-[6px]! px-4.5! py-3.5!`;

type ReplyRun = Pick<RunView, 'status' | 'model_selection'> &
  Partial<Pick<RunView, 'workspace' | 'workspaces'>>;
type WechatDelivery = NonNullable<RunView['wechat_delivery']>;
type ReplyFacts = Pick<RunTranscript, 'goal_result' | 'usage'>;
type ReplyDisplayProps = {
  botId: string;
  botAvatar?: string;
  userAvatar?: string | null;
  run?: ReplyRun | null;
  facts?: ReplyFacts;
  receipt?: ReactNode;
  research?: PublicWebResearchReceipt;
  reportRunId?: string;
  browserFileRunId?: string;
};

const wechatDeliveryLabels: Record<WechatDelivery, string> = {
  pending: '已接收本次微信委托，可以关闭网页。',
  unbound: '未绑定微信，本次结果仅保存在对话中。',
  sending: '正在向微信提交本次结果。',
  accepted: '微信已受理本次结果。',
  failed: '微信投递失败，可在对话中查看结果。',
  unknown: '微信投递结果未知，不会自动重发。',
  skipped: '本次结果未发送到微信。',
};
const goalLabels: Record<NonNullable<ReplyFacts['goal_result']>['status'], string> = {
  completed: '已完成',
  partial: '部分完成',
  blocked: '待补充或处理',
  cancelled: '已停止',
  unknown: '结果待核对',
};
const outcomeLabels: Record<
  NonNullable<ReplyFacts['goal_result']>['outcomes'][number]['status'],
  string
> = {
  achieved: '已完成',
  not_done: '未完成',
  blocked: '受阻',
  unknown: '待核对',
};
const researchEvidenceLabels: Record<
  PublicWebResearchReceipt['sources'][number]['evidence'],
  string
> = {
  search_summary: '搜索摘要',
  page_read: '取得网页正文',
  page_excerpt: '取得网页节选',
};

const tokenFormat = new Intl.NumberFormat('zh-CN');
const terminalRunStatuses = new Set(['done', 'failed', 'cancelled']);
const reportSummary = (r: NonNullable<RunView['browser_report']>) =>
  `截至 ${r.cutoff}，共 ${r.total} 项任务，其中 ${r.overdue} 项逾期。`;
const formatSize = (b: number) =>
  b >= 1024 * 1024
    ? `${(b / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(b / 1024))} KB`;

function attachmentSubtitle(att: MessageAttachmentView): string {
  const sheets = att.sheet_count ?? att.sheet_names?.length;
  return [
    att.kind.toUpperCase(),
    formatSize(att.byte_size),
    att.kind === 'image' && att.width && att.height && `${att.width}×${att.height}`,
    att.page_count != null && `${att.page_count} 页`,
    sheets && `${sheets} 个工作表`,
    att.row_count != null && `${att.row_count} 行`,
    att.parse_status === 'no_extractable_text' && '扫描件/无可提取文本',
    att.parse_status === 'failed' && '解析失败',
  ]
    .filter(Boolean)
    .join(' · ');
}

function UserBubble({
  content,
  skill,
  attachments,
  stagedAttachments,
  conversationId,
  messageId,
  avatar,
}: {
  content: string;
  skill?: MessageHistoryItem['skill'];
  attachments?: readonly MessageAttachmentView[];
  stagedAttachments?: readonly StagedChatAttachment[];
  conversationId?: string;
  messageId?: string;
  avatar?: string | null;
}) {
  const attached = decodeChatMessage(content);
  const items = attachments?.length
    ? attachments.map((att) => {
        const url =
          conversationId && messageId
            ? messageAttachmentDownloadUrl(conversationId, messageId, att.attachment_id)
            : null;
        return {
          key: att.attachment_id,
          filename: att.filename,
          subtitle: attachmentSubtitle(att),
          img: att.kind === 'image' ? url : null,
          url,
          lazy: true,
        };
      })
    : (stagedAttachments ?? []).map((att) => ({
        key: att.objectId,
        filename: att.filename,
        subtitle: `${att.kind.toUpperCase()} · ${formatSize(att.byteSize)}`,
        img: att.kind === 'image' ? (att.previewUrl ?? null) : null,
        url: null,
        lazy: false,
      }));

  return (
    <Message from="user" className={`${messageLayoutClass} justify-end`} data-message-role="user">
      <Message.Content variant="bubble" className={userBubbleClass}>
        {skill ? (
          <Badge
            variant="glass"
            className="mb-1 max-w-full whitespace-normal [overflow-wrap:anywhere]"
          >
            技能 · {skill.name} · 版本 {skill.revision}
          </Badge>
        ) : null}
        {items.length ? (
          <ul
            aria-label={attachments?.length ? '消息附件' : '已发送附件'}
            data-testid={attachments?.length ? 'message-attachments' : undefined}
            className="mb-2 flex flex-wrap gap-2 text-xs"
          >
            {items.map((item) => (
              <li
                key={item.key}
                className="flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-separator/80 bg-background/75 p-2"
              >
                {item.img ? (
                  <img
                    src={item.img}
                    alt={item.filename}
                    loading={item.lazy ? 'lazy' : undefined}
                    className="size-12 shrink-0 rounded-lg border border-separator/50 object-cover"
                  />
                ) : (
                  <FileText aria-hidden="true" className="size-5 shrink-0 text-brand-ink" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="max-w-48 truncate font-medium" title={item.filename}>
                    {item.filename}
                  </p>
                  <p className="text-[11px] text-muted-foreground">{item.subtitle}</p>
                </div>
                {item.url ? (
                  <a
                    href={item.url}
                    download={item.filename}
                    aria-label={`下载 ${item.filename}`}
                    className="along-control inline-flex size-7 shrink-0 items-center justify-center rounded-full text-brand-ink hover:bg-muted"
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {attached?.files_to_analyze_as_data.length ? (
          <ul aria-label="附件" className="mb-1 space-y-1 text-xs">
            {attached.files_to_analyze_as_data.map((file, i) => (
              <li key={i}>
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
      </Message.Content>
      <UserAvatar avatar={avatar} className={avatarClass} />
    </Message>
  );
}

const FrozenScopePaths = ({ title, paths }: { title: string; paths: readonly string[] }) => (
  <div className="space-y-0.5">
    <p className="font-medium text-foreground">
      {title}
      <span className="font-normal text-muted-foreground">（{paths.length} 项）</span>
    </p>
    {paths.length ? (
      <ul className="space-y-0.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
        {paths.map((p) => (
          <li key={p}>{p || '工作区根目录'}</li>
        ))}
      </ul>
    ) : (
      <p className="text-[11px] text-muted-foreground">无</p>
    )}
  </div>
);

export const WechatReceipt = ({
  runId,
  delivery,
  detached = false,
  originalText,
}: {
  runId: string;
  delivery: WechatDelivery;
  detached?: boolean;
  originalText?: string;
}) => (
  <p
    role="status"
    className="text-sm leading-5 text-secondary-foreground [overflow-wrap:anywhere]"
    data-wechat-run-id={runId}
  >
    {detached ? (originalText ? `“${originalText}” · ` : `运行 ${runId} · `) : null}
    {wechatDeliveryLabels[delivery]}
  </p>
);

const BrowserReportLink = ({ runId }: { runId: string }) => (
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
            {receipt.sources.map((src, i) => (
              <li key={`${src.url}:${i}`} className="[overflow-wrap:anywhere]">
                <a
                  className="along-control inline-block min-h-6 text-brand-ink underline"
                  href={src.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {src.title || src.url}
                </a>
                <span className="ml-2 text-secondary-foreground">
                  {researchEvidenceLabels[src.evidence]}
                </span>
                {src.evidence === 'search_summary' && src.snippet ? (
                  <p className="text-secondary-foreground">{src.snippet}</p>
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
  const tokens = facts?.usage?.tokens;
  const scopes = [
    ...(run?.workspace
      ? [
          {
            key: 'legacy',
            heading: run.workspace.label,
            readable: run.workspace.readable_paths,
            writable: run.workspace.writable_paths,
            outputs: undefined as readonly string[] | undefined,
            note: '仅操作登记的受管文件；若为副本，不直接修改未登记原件。此摘要不会重新授权或扩大原运行范围。',
          },
        ]
      : []),
    ...(run?.workspaces ?? []).map((ws) => ({
      key: ws.workspace_id,
      heading: `${ws.label} · ${ws.workspace_id}`,
      readable: ws.readable_paths,
      writable: ws.writable_paths,
      outputs: ws.output_directories,
      note: '此摘要是本次运行冻结的范围，不会重新授权或扩大权限。',
    })),
  ];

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
                  {goal.outcomes.map((o, i) => (
                    <li key={i} className="space-y-0.5">
                      <p className="break-words text-foreground">
                        <span className="text-muted-foreground">{outcomeLabels[o.status]} · </span>
                        {o.description}
                      </p>
                      {o.receipt_refs.length ? (
                        <p className="font-mono text-[11px] text-muted-foreground">
                          已接受回执：{o.receipt_refs.join('、')}
                        </p>
                      ) : null}
                    </li>
                  ))}
                  {goal.outcomes.length > 1 ? (
                    <li className="text-muted-foreground">
                      {goal.outcomes.filter((o) => o.status === 'achieved').length}/
                      {goal.outcomes.length} 项完成
                    </li>
                  ) : null}
                </ul>
              ) : null}
              {scopes.length ? (
                <details className="along-disclosure border-b border-separator pb-2">
                  <summary className="cursor-pointer font-medium text-foreground">
                    冻结资料范围
                  </summary>
                  <div className="mt-2 space-y-2.5">
                    {scopes.map((s) => (
                      <div className="space-y-1.5" key={s.key}>
                        <p className="font-medium text-foreground">{s.heading}</p>
                        <FrozenScopePaths title="可读取" paths={s.readable} />
                        <FrozenScopePaths title="可修改" paths={s.writable} />
                        {s.outputs?.length ? (
                          <>
                            <FrozenScopePaths title="可创建文件的目录" paths={s.outputs} />
                            <p className="text-[11px] text-muted-foreground">
                              仅可创建新文件，不可覆盖已有名称或创建目录。
                            </p>
                          </>
                        ) : null}
                        <p className="text-[11px] text-muted-foreground">{s.note}</p>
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

const AssistantReply = ({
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
}) => (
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

const ReplyExtras = ({
  reportRunId,
  browserFileRunId,
  sandboxRunId,
  research,
}: {
  reportRunId?: string;
  browserFileRunId?: string;
  sandboxRunId?: string;
  research?: PublicWebResearchReceipt;
}) => (
  <>
    {reportRunId ? <BrowserReportLink runId={reportRunId} /> : null}
    {browserFileRunId ? (
      <BrowserReplyFiles key={browserFileRunId} runId={browserFileRunId} />
    ) : null}
    {sandboxRunId ? (
      <SandboxReplyArtifacts key={`sandbox:${sandboxRunId}`} runId={sandboxRunId} />
    ) : null}
    {research ? <PublicWebResearch receipt={research} /> : null}
  </>
);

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
}: ReplyDisplayProps & {
  message: MessageHistoryItem;
  conversationId?: string;
  standingConversationId?: string;
}) {
  if (message.role === 'user') {
    return (
      <li className="min-w-0">
        <UserBubble
          content={message.content}
          skill={message.skill}
          attachments={message.attachments}
          conversationId={conversationId ?? standingConversationId}
          messageId={message.message_id}
          avatar={userAvatar}
        />
        {receipt ? <div className="mt-2 space-y-1 text-right">{receipt}</div> : null}
      </li>
    );
  }
  return (
    <li className="min-w-0">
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
        <ReplyExtras
          reportRunId={reportRunId}
          browserFileRunId={browserFileRunId}
          sandboxRunId={message.reply_run_id ?? undefined}
          research={research}
        />
      </AssistantReply>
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
}: ReplyDisplayProps & {
  original: string | null;
  skill?: MessageHistoryItem['skill'];
  stagedAttachments?: readonly StagedChatAttachment[];
  text: string;
  streaming: boolean;
  answerFinal?: boolean;
  sandboxRunId?: string;
}) {
  return (
    <section id="run-reply" className="min-w-0 space-y-6" aria-label="当前回复">
      {original !== null ? (
        <UserBubble
          content={original}
          skill={skill}
          stagedAttachments={stagedAttachments}
          avatar={userAvatar}
        />
      ) : null}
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
        <ReplyExtras
          reportRunId={reportRunId}
          browserFileRunId={browserFileRunId}
          sandboxRunId={!streaming ? sandboxRunId : undefined}
          research={!streaming ? research : undefined}
        />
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
      </AssistantReply>
    </section>
  );
}

type RepliesTask = Pick<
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

export function ConversationReplies({
  task,
  conversationId,
  replyRuns,
  standingConversationId,
  botId,
  botAvatar,
  userAvatar,
}: {
  task: RepliesTask;
  conversationId?: string;
  replyRuns: ReadonlyMap<string, string>;
  standingConversationId?: string;
  botId: string;
  botAvatar?: string;
  userAvatar?: string | null;
}) {
  const { selected } = task;
  const currentRun = task.run?.run_id === selected?.runId ? task.run : null;
  const runsById = useMemo(() => new Map(task.runs.map((r) => [r.run_id, r])), [task.runs]);
  const archivedReceipts = useMemo(() => archivedReceiptMessages(task.messages), [task.messages]);
  const userMessages = useMemo(
    () => new Set(task.messages.filter((m) => m.role === 'user').map((m) => m.message_id)),
    [task.messages],
  );

  const receiptsByMessage = new Map<string, ReactNode[]>();
  const detachedReceipts: ReactNode[] = [];
  let liveReceipt: ReactNode = null;
  for (const [id, delivery] of task.wechatReceipts) {
    const orig = runsById.get(id)?.original;
    const origMsg = orig?.state === 'available' ? orig.message : null;
    const msgId =
      archivedReceipts.get(id) ??
      (origMsg && userMessages.has(origMsg.message_id) ? origMsg.message_id : null);
    if (msgId) {
      receiptsByMessage.set(msgId, [
        ...(receiptsByMessage.get(msgId) ?? []),
        <WechatReceipt key={id} runId={id} delivery={delivery} />,
      ]);
    } else if (task.liveReply && selected?.runId === id) {
      liveReceipt = <WechatReceipt key={id} runId={id} delivery={delivery} />;
    } else {
      const text = origMsg?.content
        ? (decodeChatMessage(origMsg.content)?.instruction ?? origMsg.content).trim()
        : '';
      detachedReceipts.push(
        <WechatReceipt
          key={id}
          runId={id}
          delivery={delivery}
          originalText={text.length > 64 ? `${text.slice(0, 64)}…` : text}
          detached
        />,
      );
    }
  }

  const allRuns = currentRun ? [...task.runs, currentRun] : task.runs;
  const reportsByRun = new Map(
    allRuns.flatMap((r) => (r.browser_report ? [[r.run_id, r.browser_report]] : [])),
  );
  const browserFileRuns = new Set(
    allRuns.filter((r) => r.browser_use && terminalRunStatuses.has(r.status)).map((r) => r.run_id),
  );
  const browserReplyMessages = new Map<string, string>();
  const archivedReportMessages = new Map<string, string>();
  for (const [msgId, runId] of replyRuns) {
    if (browserFileRuns.has(runId)) browserReplyMessages.set(runId, msgId);
    if (reportsByRun.has(runId)) archivedReportMessages.set(runId, msgId);
  }
  const liveRunId = (has: (id: string) => boolean, archived: Map<string, string>) =>
    task.liveReply && selected && has(selected.runId) && !archived.has(selected.runId)
      ? selected.runId
      : undefined;
  const liveBrowserFileId = liveRunId((id) => browserFileRuns.has(id), browserReplyMessages);
  const liveReportId = liveRunId((id) => reportsByRun.has(id), archivedReportMessages);
  const liveReport = liveReportId ? reportsByRun.get(liveReportId) : undefined;
  const transcript = selected ? task.transcript.get(selected.runId) : null;
  const goalResult = currentRun?.goal_result ?? transcript?.goal_result;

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
          text={
            (goalResult ? goalResult.answer : transcript?.text) ||
            (liveReport ? reportSummary(liveReport) : '')
          }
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
        .filter(([id]) => id !== liveReportId && !archivedReportMessages.has(id))
        .map(([id, report]) => (
          <AssistantReply key={id} botId={botId} avatar={botAvatar}>
            <p>{reportSummary(report)}</p>
            <BrowserReportLink runId={id} />
          </AssistantReply>
        ))}
    </>
  );
}
