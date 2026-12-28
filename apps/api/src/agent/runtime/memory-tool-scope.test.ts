import { describe, expect, test } from 'bun:test';
import type { HarnessR3ContextStart } from '../../platform/harness-contracts';
import { isAccountMemoryAdvice } from './memory-tool-scope.js';
import { isDirectAnswerEligible } from './runtime-loop.js';

function fakeStart(
  content: string,
  tools: Array<{ name: string }> = [{ name: 'finish_goal' }],
): HarnessR3ContextStart {
  return {
    r3_context: {
      input: { type: 'user', content, message_id: '00000000-0000-4000-8000-000000000001' },
    },
    tools,
    trusted_context: {},
  } as unknown as HarnessR3ContextStart;
}

describe('isAccountMemoryAdvice', () => {
  test('routes personal profile and daily priority questions to account memory advice', () => {
    expect(isAccountMemoryAdvice('你对我有哪些认识')).toBe(true);
    expect(isAccountMemoryAdvice('你记住我什么？')).toBe(true);
    expect(isAccountMemoryAdvice('你记得我吗？')).toBe(true);
    expect(isAccountMemoryAdvice('根据共享记忆，你对我有哪些认识？')).toBe(true);
    expect(isAccountMemoryAdvice('客户演示怎么开头？')).toBe(true);
    expect(isAccountMemoryAdvice('客户演示，怎么开头？')).toBe(true);
    expect(isAccountMemoryAdvice('我的客户演示应该怎么开场？')).toBe(true);
    expect(isAccountMemoryAdvice('根据我的记忆，客户演示怎么开头？')).toBe(true);
    expect(isAccountMemoryAdvice('帮我梳理今天最重要的三件事')).toBe(true);
    expect(isAccountMemoryAdvice('结合我的共享记忆，帮我梳理一下今天最重要的三件事')).toBe(true);
    expect(isAccountMemoryAdvice('What do you remember about me?')).toBe(true);
    expect(isAccountMemoryAdvice('Based on my shared memory, what do you know about me?')).toBe(
      true,
    );
  });

  test('does not hijack explicit memory-save, forget, or mixed directives', () => {
    expect(isAccountMemoryAdvice('请记住我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('请记住我喜欢简洁的回答，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('请记住我不怎么吃辣，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('请帮我记住我不怎么吃辣，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('麻烦你先帮我记住我不怎么吃辣，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('你对我有哪些认识？另外请记住我不吃辣')).toBe(false);
    expect(isAccountMemoryAdvice('你对我有哪些认识 另外请记住我不吃辣')).toBe(false);
    expect(isAccountMemoryAdvice('你对我有哪些认识 另外记住我不吃辣')).toBe(false);
    expect(isAccountMemoryAdvice('请记住我什么都吃')).toBe(false);
    expect(isAccountMemoryAdvice('你对我有哪些认识 另外记住我什么都吃')).toBe(false);
    expect(isAccountMemoryAdvice('你对我有哪些认识 另外忘掉我的饮食偏好')).toBe(false);
    expect(isAccountMemoryAdvice('麻烦你帮我记一下我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('帮我把周报写到 weekly.md，你对我有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('请记一下我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('帮我记住我的时区偏好')).toBe(false);
    expect(isAccountMemoryAdvice('Remember I prefer concise answers')).toBe(false);
    expect(isAccountMemoryAdvice('请忘掉我之前的项目安排')).toBe(false);
    expect(isAccountMemoryAdvice('客户演示怎么开头？顺便搜索竞品资料')).toBe(false);
    expect(isAccountMemoryAdvice('按我平时的客户演示习惯，帮我查找一下最新行业数据')).toBe(false);
    expect(isAccountMemoryAdvice('三分钟后提醒我准备客户演示')).toBe(false);
    expect(isAccountMemoryAdvice('把客户演示要点存入记忆，怎么开场？')).toBe(false);
    expect(isAccountMemoryAdvice('帮我查天气，怎么准备？')).toBe(false);
    expect(isAccountMemoryAdvice('帮我记着客户演示，怎么开场？')).toBe(false);
  });
});

describe('isDirectAnswerEligible', () => {
  test('requires both a positively vetted read-only advice prompt and a read-only tool surface', () => {
    const withWriteTools = [{ name: 'finish_goal' }, { name: 'write_workspace_file' }];
    expect(isDirectAnswerEligible(fakeStart('你对我有哪些认识'))).toBe(true);
    expect(isDirectAnswerEligible(fakeStart('你记得我吗？'))).toBe(true);
    expect(
      isDirectAnswerEligible(fakeStart('结合我的共享记忆，帮我梳理一下今天最重要的三件事')),
    ).toBe(true);
    expect(isDirectAnswerEligible(fakeStart('What do you remember about me?'))).toBe(true);
    // Unavailable write/external-action requests on a read-only Bot must NOT auto-complete as achieved.
    expect(isDirectAnswerEligible(fakeStart('帮我把周报写到 weekly.md'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('请给客户发邮件征求意见'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('解释一下 Raft 共识算法'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('帮我把周报写到 weekly.md', withWriteTools))).toBe(
      false,
    );
    expect(
      isDirectAnswerEligible(
        fakeStart('帮我把周报写到 weekly.md，你对我有哪些认识？', withWriteTools),
      ),
    ).toBe(false);
    expect(
      isDirectAnswerEligible(fakeStart('What do you remember about me?', withWriteTools)),
    ).toBe(false);
  });

  test('rejects reminder directives, blocked downloads, followups, and explicit saves', () => {
    expect(isDirectAnswerEligible(fakeStart('明天叫我起床'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('明天记得叫我起床'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('后天别忘了通知我交报告'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('请记住我喜欢简洁的回答'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('请记一下我喜欢简洁的回答'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('请记住我不怎么吃辣，你对我还有哪些认识？'))).toBe(
      false,
    );
    expect(isDirectAnswerEligible(fakeStart('请帮我记住我不怎么吃辣，你对我还有哪些认识？'))).toBe(
      false,
    );
    expect(
      isDirectAnswerEligible(fakeStart('麻烦你先帮我记住我不怎么吃辣，你对我还有哪些认识？')),
    ).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你对我有哪些认识？另外请记住我不吃辣'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你对我有哪些认识 另外请记住我不吃辣'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你对我有哪些认识 另外记住我不吃辣'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('请记住我什么都吃'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你对我有哪些认识 另外记住我什么都吃'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你对我有哪些认识 另外忘掉我的饮食偏好'))).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你好'), { browserDownloadBlock: true })).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你好'), { followup: true })).toBe(false);
  });
});
