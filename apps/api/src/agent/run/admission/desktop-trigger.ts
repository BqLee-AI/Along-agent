import { extractPublicBrowserUrl } from './browser-trigger.js';
import {
  CLAUSE_NEGATION_RE,
  clauseHasUnnegatedMatch,
  splitClauses,
  stripQuotedAndBlockquoted,
} from './text-clauses.js';

const DESKTOP_EXPLICIT_TOOL_RE =
  /(?:computer[\s-]?use|desktop[\s_]?use|桌面操控|桌面控制|桌面伴侣|电脑操控|电脑控制|操作电脑|控制电脑|操控电脑|操控桌面|控制桌面)/iu;

const DESKTOP_SURFACE_ZH_RE =
  /(?:电脑|桌面|屏幕|本机|鼠标|键盘|任务栏|开始菜单|本地应用|本地软件|本机软件|windows)/iu;

const DESKTOP_ACTION_OR_QUERY_ZH_RE =
  /(?:操作|控制|操控|接管|打开|启动|点击|点开|双击|右键|拖动|拖拽|滚动|输入|敲|按下|快捷键|切换|切到|关掉|关闭|看看|看下|查看|查一下|找一下|截屏|截图|帮我|能不能|可以.*吗|能否|行不行|支不支持|怎么用)/u;

const DESKTOP_APP_LAUNCH_ZH_RE =
  /(?:打开|启动|点开|切到|切换到|关掉|关闭)\s*(?:一下)?\s*(?:edge|microsoft\s*edge|chrome|google\s*chrome|firefox|浏览器|企业微信|微信|wechat|飞书|feishu|lark|钉钉|dingtalk|qq音乐|qq|腾讯会议|抖音|b站|哔哩哔哩|网易云音乐|剪映|记事本|notepad|计算器|资源管理器|文件管理器|终端|powershell|cmd|word|excel|ppt|vscode|cursor|设置|控制面板|本地应用|本地软件|桌面软件|[A-Za-z0-9\u4e00-\u9fa5]{1,14}(?:软件|应用|客户端|程序))/iu;

const DESKTOP_APP_TASK_ZH_RE =
  /(?:(?:用|在|通过|给|去|进|到)\s*)?(?:企业微信|微信|飞书|钉钉|qq|edge|chrome|记事本|vscode|cursor)[^\n。！？!?;；]{0,24}(?:发(?:条|个|一下)?消息|回复|搜索|找一下|查一下|打字|输入|点一下|点击|看看|看下)/iu;

const DESKTOP_EN_RE =
  /\b(?:control|operate|click|open|launch|type\s+on|look\s+at|take\s+a\s+screenshot\s+of)\s+(?:my\s+)?(?:computer|desktop|screen|pc|windows|edge|chrome|notepad|calculator|feishu|lark|wechat)\b/iu;

const EXIT_DESKTOP_CONTINUATION_RE =
  /(?:(?:不要|不用|不必|不需要|别|停止|结束|退出|取消)(?:再)?(?:操作|控制|操控|用)?(?:我的)?(?:电脑|桌面|屏幕|computer[\s-]?use|desktop[\s_]?use)|切回普通聊天|普通聊天就行|文字回答就行)/iu;

const NON_DESKTOP_TOPIC_SWITCH_RE =
  /(?:(?:帮我|请)?(?:设(?:置|定)?|新建|创建|取消|删除)(?:一?[个条])?[^\n。！？!?，,]{0,10}提醒|提醒我|登记资料|受管资料|工作区(?:文件|资料|目录)|\bremind\s+me\b|\bset\s+(?:a\s+)?reminder\b)/iu;

/**
 * Detects whether a chat message asks about or requests local Windows desktop
 * control (`desktop_use`). Uses prefix-only negation matching so valid phrases
 * like "打开微信取消静音" or "看看电脑屏幕为什么不能点了" still match.
 */
export function hasDesktopControlIntent(
  text: string,
  options?: { allowPublicUrl?: boolean },
): boolean {
  const cleaned = stripQuotedAndBlockquoted(text).trim();
  if (!cleaned) return false;
  if (!options?.allowPublicUrl && extractPublicBrowserUrl(cleaned)) return false;

  const clauses = splitClauses(cleaned);
  for (const clause of clauses) {
    if (clauseHasUnnegatedMatch(clause, DESKTOP_EXPLICIT_TOOL_RE, { allowMetaPrefix: true })) {
      return true;
    }
    if (clauseHasUnnegatedMatch(clause, DESKTOP_APP_LAUNCH_ZH_RE, { allowMetaPrefix: true })) {
      return true;
    }
    if (clauseHasUnnegatedMatch(clause, DESKTOP_APP_TASK_ZH_RE, { allowMetaPrefix: true })) {
      return true;
    }
    if (clauseHasUnnegatedMatch(clause, DESKTOP_EN_RE, { allowMetaPrefix: true })) {
      return true;
    }
    const surfaceMatch = DESKTOP_SURFACE_ZH_RE.exec(clause);
    if (
      surfaceMatch &&
      DESKTOP_ACTION_OR_QUERY_ZH_RE.test(clause) &&
      !CLAUSE_NEGATION_RE.test(clause.slice(0, surfaceMatch.index))
    ) {
      const actionMatch = DESKTOP_ACTION_OR_QUERY_ZH_RE.exec(clause);
      if (actionMatch && !CLAUSE_NEGATION_RE.test(clause.slice(0, actionMatch.index))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true when a follow-up turn inside an active desktop conversation should
 * stay on `desktop_use` (e.g. Turn 1 "打开飞书" -> Turn 2 "给江涵发一句你好"),
 * unless the user explicitly exits desktop control or switches to reminders/workspace/URL.
 */
export function shouldContinueDesktopConversation(text: string): boolean {
  const cleaned = stripQuotedAndBlockquoted(text).trim();
  if (!cleaned) return false;
  if (extractPublicBrowserUrl(cleaned)) return false;
  if (EXIT_DESKTOP_CONTINUATION_RE.test(cleaned)) return false;
  if (NON_DESKTOP_TOPIC_SWITCH_RE.test(cleaned)) return false;
  return true;
}
