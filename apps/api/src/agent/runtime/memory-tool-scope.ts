import { findReminderDirective } from '@along/time-core';

// A model allowed to read an account conclusion is not thereby allowed to copy it
// into a new persistent note, search query, workspace file, or delivery channel.
// These local reads neither accept free-form output nor publish a second copy.
const localReads: Record<string, true> = {
  finish_goal: true,
  get_user_prefs: true,
  list_tasks: true,
  get_task: true,
  list_followups: true,
  read_brief_cards: true,
  read_run_observation: true,
};
export const permitsMemoryContextTool = (name: string) => Object.hasOwn(localReads, name);

// A topic match (including a match from the Bot's role) ranks recall candidates;
// it is not evidence that the turn can be answered without business tools.
const actionOrToolKeywords =
  /[\n\r;；:"“”「」『』`/]|并且|同时|顺便|然后|提醒|待办|取消|日程|时区|查询|查找|查一下|查下|查查|帮我查|查天气|搜索|搜一下|搜下|帮我搜|联网|资料|文档|文件|工作区|读取|发送|新建|创建|写入|写到|存到|存入|放到|保存|修改|改成|改为|下载|上传|\b(?:and|then|remind|reminder|cancel|timer|schedule|timezone|search|browse|lookup|look up|file|document|workspace|send|save|write|edit|download|upload)\b/iu;

// Only complete bare recall questions like "你记住我什么？" or "你忘记我了吗？" are
// exempt; any other occurrence of a memory-mutation verb anywhere in the prompt is
// treated as a write/forget directive.
const bareMemoryRecallQuestion =
  /^(?:(?:根据|结合|基于)(?:我的|个人|账号)?(?:共享|长期)?记忆[,，]\s*)?(?:请问)?(?:你|你们)(?:还)?(?:记住|忘记)(?:了)?(?:我|本人)?(?:的)?(?:什么|哪些|吗|了吗)(?:信息|内容|事|事情|偏好|习惯)?[?？。.!！]?$/u;

const memoryMutationVerb =
  /(?:记住|记下|记一下|记着|记下来|记录|存入|写进记忆|加到记忆|忘掉|忘记|删掉|删除|清除|移除|抹掉|\b(?:remember\s+(?:that|my|i|this|to)|store|note\s+down|forget|delete)\b)/iu;

// Anchor profile/priority matching tightly to known read-only question shapes (allowing at
// most one leading memory-context clause and no free-form trailing instructions).
const memoryProfileQuestion =
  /^(?:(?:(?:根据|结合|基于)(?:我的|个人|账号)?(?:共享|长期)?记忆[,，]\s*)?(?:(?:请)?(?:问)?(?:你|你们)?(?:对我|了解我|认识我|记得我|记住我|知道我)(?:都有|还有|有)?(?:什么|哪些)?(?:认识|了解|印象|记忆|信息|偏好|习惯|背景)?(?:吗|呢)?|(?:请)?(?:帮我|给我)?(?:梳理|总结|规划|安排|理一下|排一下)(?:一下)?(?:今天|今日|本周|近期|手头)(?:的)?(?:最重要的?|最关键的?|核心的?)?(?:三件事|几件事|重点|优先级|事项|计划|安排))|(?:based on (?:my )?(?:shared )?memor(?:y|ies),?\s*)?what do you (?:know|remember) about me)[?？。.!！]?$/iu;

export function hasMemoryWriteDirective(question: string): boolean {
  const normalized = question.normalize('NFKC').trim();
  if (bareMemoryRecallQuestion.test(normalized)) return false;
  return memoryMutationVerb.test(normalized);
}

export function isDirectMemoryProfileQuestion(text: string): boolean {
  const question = text.normalize('NFKC').trim();
  if (
    question.length > 160 ||
    actionOrToolKeywords.test(question) ||
    hasMemoryWriteDirective(question)
  )
    return false;
  return memoryProfileQuestion.test(question);
}

const memoryContextLead = /(?:(?:根据|结合|基于)(?:我的|个人|账号)?(?:共享|长期)?记忆[,，]\s*)?/iu;

export function isBlockingReminderDirective(text: string): boolean {
  // Pure read-only profile questions like "你记得我吗？" contain "记得" (which time-core
  // also treats as a reminder cue) but must not be hijacked as reminder creation.
  if (isDirectMemoryProfileQuestion(text)) return false;
  return findReminderDirective(text) >= 0;
}

const commaImperativeCue = /(?:帮我|给我|请|把|将|去|查|搜|看|做|写|发|存|记|删|改|买|订)/u;

export function isAccountMemoryAdvice(text: string): boolean {
  const question = text.normalize('NFKC').trim();
  if (
    question.length > 160 ||
    actionOrToolKeywords.test(question) ||
    hasMemoryWriteDirective(question)
  )
    return false;
  if (memoryProfileQuestion.test(question)) return true;
  // Strip at most one leading memory-context clause ("根据我的记忆，..."), then allow
  // only a single bare advice question. A pause comma before "怎么/如何" is only allowed
  // after a short non-imperative noun topic so mixed action/write clauses never get hijacked.
  const core = question.replace(new RegExp(`^${memoryContextLead.source}`, 'iu'), '').trim();
  if (!core || /、/u.test(core)) return false;
  const pauseCommaMatch = core.match(
    /^([\p{L}\p{N} ]{1,24})[,，]\s*(?:应该|一般)?(?:怎么|如何)(?:开头|开场|开始|准备|组织|表达|讲解|改进)(?:更好|比较好)?[?？。.!！]?$/u,
  );
  if (pauseCommaMatch) {
    return !commaImperativeCue.test(pauseCommaMatch[1]!);
  }
  if (/[,，]/u.test(core)) return false;
  return (
    /^[\p{L}\p{N} ]{1,96}(?:应该|一般)?(?:怎么|如何)(?:开头|开场|开始|准备|组织|表达|讲解|改进)(?:更好|比较好)?[?？。.!！]?$/u.test(
      core,
    ) ||
    /^(?:请)?(?:再)?给(?:我)?(?:一条|一些|几个)?[\p{L}\p{N} ]{1,96}(?:建议|意见)[?？。.!！]?$/u.test(
      core,
    ) ||
    /^(?:any (?:advice|tips) (?:on|for)|how should i (?:start|prepare for|approach|present)) [\p{L}\p{N} '’-]{1,96}[?!.]?$/iu.test(
      core,
    )
  );
}
