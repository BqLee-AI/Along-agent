// Only the current composed instruction can confer delivery authority. A match
// must be a complete self-addressed clause, not a mention of a send verb.
const finish =
  '(?:(?:查(?:询|找)?|调查|调研|研究|搜索|检索|分析|整理|做|写)(?:完(?:成)?|好)(?:了|之后|以后|后)?|(?:完成|结束|出结果|有结果|拿到结果|得到结果|得出结果)(?:之后|以后|后))';
const result =
  '(?:这次的?|本次的?|此次的?|这份|最终的?|研究|调查|调研|查询|搜索|分析|任务)?(?:结果|结论|报告|总结|成果|摘要|答案)';
const send = '(?:发送|发|推送|推)(?:一下)?';
const myWechat =
  '(?:(?:给|到|至)\\s*)?(?:我(?:自己|本人)?的?\\s*(?:个人|绑定的)?微信|本人(?:的)?\\s*微信)上?';
const viaWechat = '(?:(?:用|通过)\\s*)?微信\\s*';
const self = '(?:给|到|至)?\\s*(?:我(?:自己|本人)?|本人)';
const toSelf = '给(?:我(?:自己|本人)?|本人)';
const chineseDelivery = [
  `(?:[把将]\\s{0,8})?${result}\\s{0,8}${send}\\s{0,8}${myWechat}`,
  `(?:[把将]\\s{0,8})?${result}\\s{0,8}${viaWechat}${send}${self}`,
  `${viaWechat}${send}(?:\\s{0,8}${result})?${self}(?:\\s{0,8}${result})?`,
  `${send}\\s{0,8}(?:${result}\\s{0,8})?${myWechat}(?:\\s{0,8}${result})?`,
  `(?:(?:[把将]\\s{0,8})?${result}\\s{0,8})?${send}\\s{0,8}(?:${result}\\s{0,8})?微信\\s{0,8}${toSelf}(?:\\s{0,8}${result})?`,
  `(?:(?:[把将]\\s{0,8})?${result}\\s{0,8})?${toSelf}\\s{0,8}${send}\\s{0,8}微信(?:\\s{0,8}${result})?`,
].join('|');
const directive = '(?:(?:请|记得|麻烦|再)\\s*(?:直接\\s*)?|直接\\s*)';
const chinese = `(?:(?:然后|之后|并且|并|再)\\s*)?(?:${directive})?(?:${finish}\\s*[，,、]?\\s*)?(?:${directive})?(?:${chineseDelivery})(?:[，,]?\\s*(?:即可|就行|就好|谢谢))?`;

const englishResult =
  '(?:(?:the|this|my|your)\\s+)?(?:(?:final|research|search)\\s+)?(?:results?|findings|report|conclusions?|summary|answer)';
const englishDelivery = `(?:(?:send|message)\\s+(?:me\\s+${englishResult}\\s+(?:on|via|over|through|by)\\s+WeChat|${englishResult}\\s+to\\s+(?:my\\s+WeChat|me\\s+(?:on|via|over|through|by)\\s+WeChat))|WeChat\\s+me\\s+${englishResult})`;
const englishFinish =
  "(?:(?:once|when|after)\\s+(?:(?:you(?:[’']re|\\s+are)\\s+)?(?:done|finished)|(?:you\\s+)?(?:finish|complete)(?:\\s+the\\s+(?:task|research|search))?|(?:the\\s+)?(?:task|research|search)\\s+is\\s+(?:done|complete)))";
const english = `(?:(?:and\\s+then|and|then)\\s+)?(?:(?:${englishFinish}),?\\s+)?(?:(?:please|(?:could|can|would|will)\\s+you)\\s+)?${englishDelivery}(?:\\s+${englishFinish})?`;

// Only a recognizable task supplement can follow the delivery clause. Leave
// its separator and text in the task input.
const supplement =
  '(?:(?:并(?:且)?|另(?:外)?|同时|还要)\\s*(?:请\\s*)?(?:附[上带]|给出|提供|注明|标注|列[出明]|说明|引用|补充)|(?:and|also)\\s+(?:please\\s+)?(?:attach|cite|include|list|provide)\\b)';
const deliveryEnd = `(?:[。.!！?？]*$|(?=[，,。.!！]\\s*${supplement}))`;
const separatedDelivery = new RegExp(
  `[，,。.;；!！\\r\\n]\\s*(?<instruction>${chinese}|${english})${deliveryEnd}`,
  'iu',
);
const joinedDelivery = new RegExp(
  `(?:(?:然后|之后|并且|并|再)\\s*(?:${directive})?(?:${chineseDelivery})|${finish}\\s*[，,、]?\\s*(?:${directive})?(?:${chineseDelivery})|(?<!\\s)\\s+(?=(?:and|then)\\b)${english})${deliveryEnd}`,
  'iu',
);
const lead = new RegExp(`^(?:${chinese}|${english})\\s*[：:]\\s*`, 'iu');

// Match quotation/code delimiters before looking for clause boundaries. A
// barrier preserves offsets and prevents a match from spanning quoted data.
// Markdown quote continuations remain opaque until a blank line.
const opaque = new RegExp(
  [
    /(?:^|\r?\n)[ \t]{0,3}>[^\r\n]*(?:\r?\n(?![ \t]*(?:\r?\n|$))[^\r\n]*)*/,
    /(?:^|\r?\n)(?: {4}|\t)[^\r\n]*/,
    /(?:^|\r?\n)[ \t]{0,3}(?<fence>`{3,}|~{3,})[^\r\n]*(?:[\s\S]*?\r?\n[ \t]{0,3}\k<fence>[ \t]*(?=\r?\n|$)|[\s\S]*$)/u,
    /<(?<tag>pre|blockquote|code|q)\b[^>]*>[\s\S]*?(?:<\/\k<tag>\s*>|$)/u,
    /(?<ticks>`+)(?!`)[\s\S]*?(?:(?<!`)\k<ticks>(?!`)|$)/u,
    /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)/u,
    /«[^»]*(?:»|$)|＂[^＂]*(?:＂|$)/u,
    /"(?:\\[\s\S]|[^"\\])*(?:"|$)|(?<![A-Za-z])'(?:\\[\s\S]|[^'\\])*(?:'|$)/u,
  ]
    .map((part) => part.source)
    .join('|'),
  'giu',
);

// A task starts with an imperative. A colon opens a data section unless it
// immediately introduces an opaque citation, or belongs to a URL or time.
const taskHead =
  /^(?:(?:请|帮我|麻烦(?:你)?)\s*)*(?:查|调查|调研|研究|搜索|检索|分析|比较|对比|筛查|整理|梳理|核对|总结|评估|打开|阅读|读|写|列出|找|看看)|^(?:please\s+)?(?:look up|research|investigate|find|search|compare|analy[sz]e|check|review|summari[sz]e|verify|read|write|list)\b/iu;
const dataSection = /(?:[：]|(?<!\d):(?!\/\/)|:(?!\/\/|\d))(?!\s*\0)/u;
const quotedTextTask =
  /^(?:(?:请|帮我|麻烦(?:你)?)\s*)*(?:解释|翻译|复述|总结|看)\s*[：:]?\s*\0|^(?:please\s+)?(?:explain|translate|quote|summari[sz]e)\s*:?\s*\0/iu;
const embeddedPrompt =
  /为什么|怎样|怎么(?:说|写|表达)|要不要|是否应该|\b(?:why|whether|how to)\b/iu;
// A comma or a bare newline can continue reported speech. Ending the
// sentence and addressing the assistant explicitly starts a new instruction.
const attribution =
  /(?:(?<!小)说(?!明|服)|写道|提到|表示|转述|转达|转告|吩咐|嘱咐|要求|让我|叫我|建议)|\b(?:says?|said|tells?|told|asks?|asked|requests?|requested|instructs?|instructed|writes?|wrote|reads?|states?|stated|suggest(?:s|ed)?|recommend(?:s|ed)?|advis(?:e|es|ed))\b/iu;
const openAttribution = new RegExp(`(?:${attribution.source})(?:是|如下)?\\s*$`, 'iu');
const explicitDirective = /^(?:请|麻烦|please\b|(?:could|can|would|will)\s+you\b)/iu;
const illustration =
  /(?:只是|仅是|作为)(?:个|一个)?(?:示例|例子|演示)|\b(?:just|only) an example\b/iu;
const scoped =
  /(?:^|[，,。.;；!！\r\n])\s*(?:(?:但|不过|请|先|暂时)\s*)?(?:如果|假如|假设|要是|倘若|以后|今后|每天|每周|每月|每次|不(?:要|用|必|需要|准|得)|无需|请勿|别|禁止|取消|if\b)|(?:不要|不用|不需要|不准|不得|别)\s*$|\b(?:unless|never|do not|don['’]t|always|whenever|every (?:day|week|month|time)|from now on)\b/iu;
const competingDelivery =
  /(?:发|推送)[^。；;!！\r\n]{0,30}微信|(?:并|再|同时)[^。；;!！\r\n]{0,20}(?:发给|推送给)|\b(?:send|message)\b[^.;!\r\n]{0,80}\b(?:wechat|to (?!me\b))|\bwechat\s+me\b/iu;

/** Return operative task text for a supported one-shot request, otherwise null. */
export function readWechatResultTask(text: string): string | null {
  if (!/微信|wechat/iu.test(text)) return null;
  const visible = text.trimEnd().replace(opaque, (match) => '\0'.repeat(match.length));
  const separated = separatedDelivery.exec(visible);
  const delivery = separated ?? joinedDelivery.exec(visible);
  const trimmed = visible.trimStart();
  const prefix = delivery ? null : lead.exec(trimmed);
  if (!delivery && !prefix) return null;
  const start = prefix ? visible.length - trimmed.length + prefix[0].length : 0;
  const end = delivery?.index ?? visible.length;
  const after = delivery ? end + delivery[0].length : visible.length;
  const beforeDelivery = visible
    .slice(start, end)
    .trim()
    .replace(/^(?:\0+[。.!！;；\s]*)+/u, '');
  const remainder = visible.slice(after);
  const task = beforeDelivery + remainder;
  const boundary = separated?.[0][0] ?? '';
  const separateSentence = /^[。.;；!！\r\n]$/u.test(boundary);
  const instruction = separated?.groups?.instruction ?? '';
  const independentRequest =
    separateSentence &&
    (beforeDelivery.endsWith('\0') ||
      (/^[。.!！]$/u.test(boundary) &&
        explicitDirective.test(instruction) &&
        !openAttribution.test(beforeDelivery)));
  if (
    (!taskHead.test(beforeDelivery) &&
      !((prefix || separateSentence) && quotedTextTask.test(beforeDelivery))) ||
    dataSection.test(task) ||
    (!prefix && attribution.test(beforeDelivery) && !independentRequest) ||
    (!separated && embeddedPrompt.test(beforeDelivery)) ||
    (remainder !== '' && (embeddedPrompt.test(remainder) || illustration.test(remainder))) ||
    scoped.test(task) ||
    competingDelivery.test(task)
  )
    return null;
  return (text.slice(start, end) + text.slice(after)).trim();
}
