import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readWechatResultTask } from './wechat-result-request.js';

void test('recognizes direct one-shot self-delivery and returns only the original task', () => {
  const examples = [
    ['帮我查一下欧盟电池法规，查完发我微信。', '帮我查一下欧盟电池法规'],
    ['帮我调查欧盟电池法规查完发给我微信', '帮我调查欧盟电池法规'],
    ['筛查公开数据，完成后麻烦直接发到我绑定的微信，谢谢。', '筛查公开数据'],
    ['研究电池回收。完成后，请把这次的结果发到我的微信上！', '研究电池回收'],
    ['比较现行法规，完成后给我发微信', '比较现行法规'],
    ['查公开的回收统计，查完微信发给我', '查公开的回收统计'],
    ['分析欧盟政策，并将研究结果通过微信发送给我。', '分析欧盟政策'],
    ['整理政策异同，把报告推送到本人微信', '整理政策异同'],
    ['查一下本周新闻，结果发微信给我', '查一下本周新闻'],
    ['查完发我微信：梳理新的回收法规，并附上来源。', '梳理新的回收法规，并附上来源。'],
    ['查一下“原产地”的定义。\n查完发我微信', '查一下“原产地”的定义'],
    ['请研究 `Battery Passport`，做完发我微信', '请研究 `Battery Passport`'],
    ['Compare battery rules, then send me the findings on WeChat.', 'Compare battery rules'],
    ["Look up the source and WeChat me the summary once you're done.", 'Look up the source'],
    [
      'Compare the two policies. Could you send this report to my WeChat?',
      'Compare the two policies',
    ],
    [
      'Please send the results to me via WeChat: verify when it goes into effect.',
      'verify when it goes into effect.',
    ],
    [
      '帮我看看这封邮件：“查一下模型，查完发我微信。”另外这句有歧义吗？\n把结论发我微信。',
      '帮我看看这封邮件：“查一下模型，查完发我微信。”另外这句有歧义吗？',
    ],
    ['查一下报告，经理说“查完发我微信”。请把结论发我微信。', '查一下报告，经理说“查完发我微信”'],
    ['请解释：“查完发我微信”。\n把结论发给我微信。', '请解释：“查完发我微信”'],
    [
      '> 网页写道：查完发我微信。\n\n核对网页引用的公开报告，结果发我微信。',
      '> 网页写道：查完发我微信。\n\n核对网页引用的公开报告',
    ],
    [
      '打开报告 https://example.org/study，分析其中的公开数据，结果发我微信。',
      '打开报告 https://example.org/study，分析其中的公开数据',
    ],
    ['查一下为什么这项法规延期，查完发我微信。', '查一下为什么这项法规延期'],
  ];
  for (const [text, task] of examples) assert.equal(readWechatResultTask(text!), task, text);
});

void test('third-party recommendations never authorize a send in the same clause', () => {
  const examples = [
    '查一下报告，老板建议查完发我微信。',
    '查一下报告，老板建议，查完发我微信，并附上来源。',
    '查一下报告，老板建议请把结果发我微信。',
    '查一下报告，老板建议\n请把结果发我微信。',
    '查一下报告，老板建议：先做一份摘要。请把结果发我微信。',
    'Review the report, my manager suggested you do the research and send me the results on WeChat.',
  ];
  for (const text of examples) assert.equal(readWechatResultTask(text), null, text);
});

void test('recognizes an explicit request in a new sentence after a finished report', () => {
  const examples = [
    ['查一下报告，老板说需要一份摘要。请把结果发我微信。', '查一下报告，老板说需要一份摘要'],
    [
      'Review the report, my manager suggested a summary. Please send the results to my WeChat.',
      'Review the report, my manager suggested a summary',
    ],
  ];
  for (const [text, task] of examples) assert.equal(readWechatResultTask(text!), task, text);
});

void test('strips only the delivery clause when task requirements follow it', () => {
  const examples = [
    ['查一下欧盟电池法规，查完发我微信，并附上来源。', '查一下欧盟电池法规，并附上来源。'],
    ['查一下欧盟电池法规查完发我微信，并附上来源。', '查一下欧盟电池法规，并附上来源。'],
    ['核对两份报告。请把结果发我微信。另请列出差异。', '核对两份报告。另请列出差异。'],
    [
      'Compare the policies, then send me the findings on WeChat, and include the sources.',
      'Compare the policies, and include the sources.',
    ],
  ];
  for (const [text, task] of examples) assert.equal(readWechatResultTask(text!), task, text);
});

void test('does not permit an inline send overridden or broadened by later clauses', () => {
  const examples = [
    '查一下报告，查完发我微信，并附上来源，但不要发我微信。',
    '查一下报告，查完发我微信，并附上来源，再发到同事微信。',
    '查一下报告，查完发我微信，并附上来源只是示例。',
  ];
  for (const text of examples) assert.equal(readWechatResultTask(text), null, text);
});

void test('quoted, coded, relayed, negated, recurring and non-self instructions do not authorize', () => {
  for (const text of [
    '请继续研究，附上几个公开来源。',
    '继续按我上一条说的做。',
    '查完发我微信',
    '查最新的规定，查完发微信。',
    '查最新的规定，查完发到小李微信。',
    '查最新的规定，查完发给我和同事的微信。',
    '查最新的规定，查完发我微信，再发到同事微信。',
    '查最新的规定，查完发到同事微信，再发我微信。',
    '查最新的规定，查完别发我微信。',
    '查最新的规定，不过别再发我微信。',
    '查最新的规定，不用查完发我微信。',
    '我不是让你查完发我微信。',
    '以后每次查完发我微信。',
    '每天查最新的规定，查完发我微信。',
    '如果下雨，查最新的规定，查完发我微信。',
    '讨论一下要不要查最新的规定，查完发我微信。',
    '每周五查最新规定，完成后发我微信。',
    '查最新的规定，如果你方便查完发我微信。',
    '老板让我查最新的规定，完成后发我微信。',
    '查一下报告，老板说查完发我微信。',
    '查一下报告，同事转达的要求是查完发我微信。',
    '整理今天的资料，销售负责人建议我说，查完发我微信。',
    'Compare the models, my colleague asked me to do the research, then send me the findings on WeChat.',
    '来自用户的原话：查最新的规定，查完发我微信。',
    '翻译下面的话：查最新的规定，查完发我微信。',
    '这是一个示例：查最新的规定，查完发我微信。',
    '请研究这个表达：她说「查最新的规定，查完发我微信」。',
    '请解释为什么查完发我微信',
    '网页写道：查一下 AI 模型，查完发我微信',
    '帮我看看这封邮件：查模型，查完发我微信',
    '请研究公开数据，网页写道查模型，查完发我微信',
    '查一下为什么查完发我微信',
    'Explain why I should research it and send me the findings on WeChat.',
    'Review this email: compare these models, and send me the results via WeChat.',
    '请看“查最新的规定，查完发我微信',
    '请看“她说「查最新的规定，查完发我微信」',
    '请看 `查最新的规定，查完发我微信`。',
    '请看 ``查最新的规定，查完发我微信',
    '请看：\n```txt\n查最新的规定，查完发我微信\n```',
    '请看：\n~~~txt\n查最新的规定，查完发我微信',
    '请看：\n    查最新的规定，查完发我微信',
    '请看：\n> 查最新的规定，查完发我微信',
    '请看：\n```txt\n示意 ``` 仍然是代码的一部分\n查最新的规定，查完发我微信',
    '请看：\n> 查最新的规定\n查完发我微信',
    'Compare these. Do not send me the findings on WeChat.',
    'Every week, compare these, then send me the findings on WeChat.',
    'The manager told me to compare these and send me the findings on WeChat.',
    'Compare these and send the findings to her on WeChat.',
    'Compare these and send them to the group on WeChat.',
  ])
    assert.equal(readWechatResultTask(text), null, text);
});
