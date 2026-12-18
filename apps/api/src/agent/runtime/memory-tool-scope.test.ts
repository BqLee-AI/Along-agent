import { describe, expect, test } from 'bun:test';
import type { HarnessR3ContextStart } from '@along/contracts';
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
    expect(isAccountMemoryAdvice('帮我梳理今天最重要的三件事')).toBe(true);
    expect(isAccountMemoryAdvice('What do you remember about me?')).toBe(true);
  });

  test('does not hijack explicit memory-save, forget, or mixed directives', () => {
    expect(isAccountMemoryAdvice('请记住我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('请记住我喜欢简洁的回答，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('请记住我不怎么吃辣，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('请帮我记住我不怎么吃辣，你对我还有哪些认识？')).toBe(false);
    expect(isAccountMemoryAdvice('麻烦你帮我记一下我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('请记一下我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('帮我记住我的时区偏好')).toBe(false);
    expect(isAccountMemoryAdvice('Remember I prefer concise answers')).toBe(false);
    expect(isAccountMemoryAdvice('请忘掉我之前的项目安排')).toBe(false);
  });
});

describe('isDirectAnswerEligible', () => {
  test('allows read-only runs and vetted memory advice turns, but rejects runs with side-effect tools on arbitrary prompts', () => {
    const withWriteTools = [{ name: 'finish_goal' }, { name: 'write_workspace_file' }];
    expect(isDirectAnswerEligible(fakeStart('解释一下 Raft 共识算法'))).toBe(true);
    expect(isDirectAnswerEligible(fakeStart('帮我把周报写到 weekly.md', withWriteTools))).toBe(
      false,
    );
    expect(
      isDirectAnswerEligible(fakeStart('What do you remember about me?', withWriteTools)),
    ).toBe(true);
    expect(isDirectAnswerEligible(fakeStart('你对我有哪些认识', withWriteTools))).toBe(true);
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
    expect(isDirectAnswerEligible(fakeStart('你好'), { browserDownloadBlock: true })).toBe(false);
    expect(isDirectAnswerEligible(fakeStart('你好'), { followup: true })).toBe(false);
  });
});
