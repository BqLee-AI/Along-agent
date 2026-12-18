import { describe, expect, test } from 'bun:test';
import { isAccountMemoryAdvice } from './memory-tool-scope.js';

describe('isAccountMemoryAdvice', () => {
  test('routes personal profile and daily priority questions to account memory advice', () => {
    expect(isAccountMemoryAdvice('你对我有哪些认识')).toBe(true);
    expect(isAccountMemoryAdvice('帮我梳理今天最重要的三件事')).toBe(true);
    expect(isAccountMemoryAdvice('What do you remember about me?')).toBe(true);
  });

  test('does not hijack explicit memory-save or forget directives', () => {
    expect(isAccountMemoryAdvice('请记住我喜欢简洁的回答')).toBe(false);
    expect(isAccountMemoryAdvice('帮我记住我的时区偏好')).toBe(false);
    expect(isAccountMemoryAdvice('Remember I prefer concise answers')).toBe(false);
    expect(isAccountMemoryAdvice('请忘掉我之前的项目安排')).toBe(false);
  });
});
