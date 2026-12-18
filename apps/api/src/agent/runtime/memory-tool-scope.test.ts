import { describe, expect, test } from 'bun:test';
import type { HarnessR3ContextStart } from '@along/contracts';
import { isAccountMemoryAdvice } from './memory-tool-scope.js';
import { isDirectAnswerEligible } from './runtime-loop.js';

function fakeStart(content: string): HarnessR3ContextStart {
  return {
    r3_context: {
      input: { type: 'user', content, message_id: '00000000-0000-4000-8000-000000000001' },
    },
    trusted_context: {},
  } as unknown as HarnessR3ContextStart;
}

describe('isAccountMemoryAdvice', () => {
  test('routes personal profile and daily priority questions to account memory advice', () => {
    expect(isAccountMemoryAdvice('你对我有哪些认识')).toBe(true);
    expect(isAccountMemoryAdvice('帮我梳理今天最重要的三件事')).toBe(true);
    expect(isAccountMemoryAdvice('What do you remember about me?')).toBe(true);
  });

  test('does not hijack explicit memory-save, forget, or mixed directives', () => {
    expect(isAccountMemoryAdvice('请记住我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('请记住我喜欢简洁的回答，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('请记住我不怎么吃辣，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('请记一下我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('帮我记住我的时区偏好')).toBe(false);
    expect(isAccountMemoryAdvice('Remember I prefer concise answers')).toBe(false);
    expect(isAccountMemoryAdvice('请忘掉我之前的项目安排')).toBe(false);
  });
});

describe('isDirectAnswerEligible', () => {
  test('allows plain conversational and vetted memory advice turns', () => {
    expect(isDirectAnswerEligible(fakeStart('解释一下 Raft 共识算法'))).toBe(true);
    expect(isDirectAnswerEligible(fakeStart('What do you remember about me?'))).toBe(true);
    expect(isDirectAnswerEligible(fakeStart('你对我有哪些认识'))).toBe(true);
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
    expect(isDirectAnswerEligible(fakeStart('你好'), { browserDownloadBlock: true })).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你好'), { followup: true })).toBe(false);
  });
});
