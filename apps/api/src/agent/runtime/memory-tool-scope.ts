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
  /[\n\r;；:"“”「」『』`/]|并且|同时|顺便|然后|提醒|待办|取消|日程|时区|查询|查找|搜索|联网|资料|文档|文件|工作区|读取|发送|新建|创建|写入|写到|存到|放到|保存|修改|改成|改为|下载|上传|\b(?:and|then|remind|reminder|cancel|timer|schedule|timezone|search|browse|lookup|look up|file|document|workspace|send|save|write|edit|download|upload)\b/iu;

// Only complete bare recall questions like "你记住我什么？" or "你忘记我了吗？" are
// exempt; any other occurrence of a memory-mutation verb anywhere in the prompt is
// treated as a write/forget directive.
const bareMemoryRecallQuestion =
  /^(?:(?:根据|结合|基于)(?:我的|个人|账号)?(?:共享|长期)?记忆[,，]\s*)?(?:请问)?(?:你|你们)(?:还)?(?:记住|忘记)(?:了)?(?:我|本人)?(?:的)?(?:什么|哪些|吗|了吗)(?:信息|内容|事|事情|偏好|习惯)?[?？。.!！]?$/u;

const memoryMutationVerb =
  /(?:记住|记下|记一下|记录|忘掉|忘记|删掉|删除|清除|\b(?:remember\s+(?:that|my|i|this|to)|store|note\s+down|forget|delete)\b)/iu;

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

export function isAccountMemoryAdvice(text: string): boolean {
  const question = text.normalize('NFKC').trim();
  if (
    question.length > 160 ||
    actionOrToolKeywords.test(question) ||
    hasMemoryWriteDirective(question)
  )
    return false;
  if (memoryProfileQuestion.test(question)) return true;
  // A composite, quoted, or tool-oriented request is not an advice-only route.
  // This is an availability decision, not an authority check: even a match
  // leaves the tool gateway's memory boundary in force.
  if (/[,，、]/u.test(question)) return false;
  return (
    /^[\p{L}\p{N} ]{1,96}(?:怎么|如何)(?:开头|开始|准备|组织|表达|讲解|改进)(?:更好|比较好)?[?。.!！]?$/u.test(
      question,
    ) ||
    /^(?:请)?(?:再)?给(?:我)?(?:一条|一些|几个)?[\p{L}\p{N} ]{1,96}(?:建议|意见)[?。.!！]?$/u.test(
      question,
    ) ||
    /^(?:any (?:advice|tips) (?:on|for)|how should i (?:start|prepare for|approach|present)) [\p{L}\p{N} '’-]{1,96}[?!.]?$/iu.test(
      question,
    )
  );
}
