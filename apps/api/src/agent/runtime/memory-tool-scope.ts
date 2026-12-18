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

const memoryWriteDirective =
  /^(?:(?:另外|还有|顺带|同时|并且|请|帮我|替我|给我|麻烦|先|你)*(?:记住|记下|记一下|记录|忘掉|忘记|删掉|删除|清除)(?!.*(?:什么|哪些|吗|了吗|\?|？)$)|(?:please\s+)?(?:remember\s+(?:that|my|i|this|to)\b|store\b|note down\b|forget\b|delete\b))/iu;

const explicitImperativeMemoryWrite =
  /^(?:另外|还有|顺带|同时|并且|请|帮我|替我|给我|麻烦|先|你)*(?:请|帮我|替我|给我|麻烦|先)(?:请|帮我|替我|给我|麻烦|先|你)*(?:记住|记下|记一下|记录|忘掉|忘记|删掉|删除|清除)/u;

// Anchor profile/priority matching to a single question clause (allowing at most one leading
// memory-context clause and never crossing clause separators) so compound prompts like
// "你对我有哪些认识？另外请记住我不吃辣" can never match the read-only advice shortcut.
const memoryProfileQuestion =
  /^(?:(?:(?:根据|结合|基于)(?:我的|个人|账号)?(?:共享|长期)?记忆[,，]\s*)?(?:(?:请)?(?:你|你们)?(?:对我|了解我|认识我|记得我|记住我(?:什么|哪些)|知道我)[^,，。！？?!;；\n\r]{0,24}|(?:请)?(?:帮我|给我)?(?:梳理|总结|规划|安排|理一下|排一下)(?:一下)?(?:今天|今日|本周|近期|手头)[^,，。！？?!;；\n\r]{0,24}(?:最重要|重点|优先级|事项|计划|三件事)[^,，。！？?!;；\n\r]{0,8})|(?:based on (?:my )?(?:shared )?memor(?:y|ies),?\s*)?what do you (?:know|remember) about me)[?？。.!！]?$/iu;

export function hasMemoryWriteDirective(question: string): boolean {
  // Evaluate write/forget imperatives per clause independently of interrogative words in the
  // payload (e.g. "请记住我不怎么吃辣") or trailing questions in another clause.
  return question
    .normalize('NFKC')
    .split(/[,，。！？?!;；\n\r]+/u)
    .some((raw) => {
      const clause = raw.trim();
      return explicitImperativeMemoryWrite.test(clause) || memoryWriteDirective.test(clause);
    });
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
