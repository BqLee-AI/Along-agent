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
export function isAccountMemoryAdvice(text: string): boolean {
  const question = text.normalize('NFKC').trim();
  // A composite, quoted, or tool-oriented request is not an advice-only route.
  // This is an availability decision, not an authority check: even a match
  // leaves the tool gateway's memory boundary in force.
  if (
    /[\n\r,，、;；:"“”「」『』`/]|并且|同时|顺便|然后|提醒|待办|取消|日程|时区|查询|查找|搜索|联网|资料|文档|文件|工作区|读取|发送|新建|创建|写入|保存|修改|改成|改为|下载|上传|\b(?:and|then|remind|reminder|cancel|timer|schedule|timezone|search|browse|lookup|look up|file|document|workspace|send|save|write|edit|download|upload)\b/iu.test(
      question,
    )
  )
    return false;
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
