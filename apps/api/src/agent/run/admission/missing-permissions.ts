import type { MissingBotPermission } from '@along/contracts';
import {
  extractPublicBrowserUrl,
  hasInteractiveBrowserIntent,
  isNegatedOrQuotedUrl,
} from './browser-trigger.js';
import { hasDesktopControlIntent } from './desktop-trigger.js';
import { matchesPositiveClause, splitClauses } from './text-clauses.js';

// Explicit URL-less interactive website operation requests (strict to avoid Q&A false positives).
const URLLESS_BROWSER_ZH_RE =
  /(?:帮我|请)?(?:打开(?:这个|那个)?(?:网页|网站)|登录(?:这个|那个)?(?:网页|网站)|去(?:网页|网站)上(?:填表|填写|点击|点按钮|操作|提交|预约|报名|下单)|用浏览器(?:帮我)?(?:打开|操作|登录|填写|点击|提交|访问))/u;
const URLLESS_BROWSER_EN_RE =
  /\b(?:open\s+the\s+(?:website|webpage|site)|log\s*in\s+to\s+the\s+(?:website|site)|fill\s+(?:in|out)\s+the\s+(?:web\s+)?form|click\s+(?:the\s+)?buttons?\s+on\s+the\s+(?:webpage|website|site)|use\s+(?:the\s+)?browser\s+to)\b/iu;

// Explicit reminder creation/cancellation commissions (strict: never fires on casual "我记得" or "别忘了").
const CANCEL_REMINDER_ZH_RE =
  /(?:取消|删掉|删除|撤掉|撤销|关闭|停掉)(?:我|一下)?(?:明天|今天|后天|刚才|之前|那个|这个|所有|全部|一条|那条|这条)?[^\n。！？!?，,]{0,12}提醒|把[^\n。！？!?，,]{0,14}提醒(?:取消|删掉|删除|撤掉|停掉)/u;
const CANCEL_REMINDER_EN_RE =
  /\b(?:cancel|delete|remove)\s+(?:my\s+|the\s+|that\s+)?reminders?\b/iu;

const CREATE_REMINDER_ZH_RE =
  /(?:(?:帮我|请)?(?:设(?:置|定)?|新建|创建|加|定)(?:一?[个条])?[^\n。！？!?，,]{0,10}提醒|提醒我[^\n。！？!?，,]{1,40}|(?:点|分钟后|小时后|秒后|明天|后天|今天|周[一二三四五六日天]|下周|\d{1,2}[:：]\d{2})[^\n。！？!?，,]{0,12}(?:提醒我?|叫我|通知我))/u;
const CREATE_REMINDER_EN_RE =
  /\b(?:remind\s+me\b|set\s+(?:a\s+|an\s+)?reminder\b|create\s+(?:a\s+|an\s+)?reminder\b)/iu;

// Explicit managed-workspace requests (must reference 受管资料/登记资料/工作区, not generic code/text).
const WORKSPACE_ZH_RE =
  /(?:(?:读取|查看|搜索|查找|打开|整理|修改|更新|编辑|写入|新建|创建|改一下|查一下)[^\n。！？!?，,]{0,10}(?:登记资料|受管资料|受管文件|工作区(?:文件|资料|目录))|(?:在|从|去)(?:我的)?(?:登记资料|受管资料|工作区)(?:目录|文件)?(?:里|中)?(?:查找|搜索|读取|查看|修改|新建|创建|整理))/u;
const WORKSPACE_EN_RE =
  /\b(?:read|search|edit|update|list|check)\s+(?:my\s+|the\s+)?(?:registered\s+workspace|managed\s+workspace|workspace\s+files?)\b/iu;

export interface DetectMissingPermissionsInput {
  text: string;
  hasFiles: boolean;
  hasAttachments: boolean;
  hasNewsEdition: boolean;
  hasCardRef: boolean;
  hasClarification: boolean;
  hasTargetContinuation: boolean;
  suppliedFeishuUrl: string | null;
  hasSkill: boolean;
  hasWechatTask: boolean;
  downloadRequested: boolean;
  explicitBrowserUse: boolean;
  effectiveBrowserUse: boolean;
  allowedTools: ReadonlySet<string>;
  allowedWorkspaces: ReadonlySet<string>;
  browserEnabled: boolean;
}

/**
 * Pure admission-time detector for common capabilities explicitly requested by the user
 * that are currently disabled on this Bot. Strictly conservative to guarantee zero false
 * positives (and therefore +0 prompt bytes) on ordinary chat, Q&A, coding, or authorized turns.
 */
export function detectMissingBotPermissions(
  input: DetectMissingPermissionsInput,
): MissingBotPermission[] {
  if (
    input.hasNewsEdition ||
    input.hasCardRef ||
    input.hasClarification ||
    input.hasTargetContinuation ||
    input.suppliedFeishuUrl ||
    input.hasWechatTask ||
    input.downloadRequested ||
    input.explicitBrowserUse ||
    input.effectiveBrowserUse
  ) {
    return [];
  }

  const missing: MissingBotPermission[] = [];
  const clauses = splitClauses(input.text);
  const rawPublicUrl =
    !input.hasFiles && !input.hasAttachments ? extractPublicBrowserUrl(input.text) : null;
  const publicUrl =
    rawPublicUrl && !isNegatedOrQuotedUrl(input.text, rawPublicUrl) ? rawPublicUrl : null;
  const interactiveWithUrl = publicUrl !== null && hasInteractiveBrowserIntent(input.text);
  const explicitUrlLessBrowser =
    !input.hasFiles &&
    !input.hasAttachments &&
    !input.hasSkill &&
    (matchesPositiveClause(clauses, URLLESS_BROWSER_ZH_RE) ||
      matchesPositiveClause(clauses, URLLESS_BROWSER_EN_RE));

  let reportedBrowserUse = false;
  if (
    input.browserEnabled &&
    !input.allowedTools.has('browser_use') &&
    !input.hasFiles &&
    !input.hasAttachments &&
    !input.hasSkill &&
    (interactiveWithUrl || explicitUrlLessBrowser)
  ) {
    missing.push({ tool_id: 'browser_use', label: '交互式操作网页' });
    reportedBrowserUse = true;
  }

  if (
    !reportedBrowserUse &&
    input.browserEnabled &&
    publicUrl !== null &&
    !input.allowedTools.has('browser_read_public_page') &&
    !input.allowedTools.has('browser_use')
  ) {
    missing.push({ tool_id: 'browser_read_public_page', label: '读取公开网页' });
  }

  const asksCancelReminder =
    matchesPositiveClause(clauses, CANCEL_REMINDER_ZH_RE) ||
    matchesPositiveClause(clauses, CANCEL_REMINDER_EN_RE);
  if (asksCancelReminder && !input.allowedTools.has('cancel_reminder')) {
    missing.push({ tool_id: 'cancel_reminder', label: '取消提醒' });
  }

  const asksCreateReminder =
    !asksCancelReminder &&
    (matchesPositiveClause(clauses, CREATE_REMINDER_ZH_RE) ||
      matchesPositiveClause(clauses, CREATE_REMINDER_EN_RE));
  if (asksCreateReminder && !input.allowedTools.has('create_reminder')) {
    missing.push({ tool_id: 'create_reminder', label: '创建提醒' });
  }

  if (
    !input.hasFiles &&
    !input.hasAttachments &&
    (!input.allowedTools.has('workspace_read') || input.allowedWorkspaces.size === 0) &&
    (matchesPositiveClause(clauses, WORKSPACE_ZH_RE) ||
      matchesPositiveClause(clauses, WORKSPACE_EN_RE))
  ) {
    missing.push({ tool_id: 'workspace_read', label: '访问受管资料' });
  }

  if (
    !input.hasFiles &&
    !input.hasAttachments &&
    !input.hasSkill &&
    !input.allowedTools.has('desktop_use') &&
    hasDesktopControlIntent(input.text)
  ) {
    missing.push({ tool_id: 'desktop_use', label: '本机桌面操控' });
  }

  return missing;
}
