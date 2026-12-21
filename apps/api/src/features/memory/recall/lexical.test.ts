import { describe, expect, test } from 'bun:test';
import { extractLexicalQuery, normalizeTriggerHints, triggerHintMatches } from './lexical.js';

describe('extractLexicalQuery', () => {
  test('extracts exact compound identifiers with whole-token boundaries', () => {
    const standalone = extractLexicalQuery('XQ-4792');
    expect(standalone.identifiers).toEqual(['xq-4792']);
    expect(standalone.standaloneIdentifier).toBe(true);
    const rx = new RegExp(standalone.identifierPatterns[0]!, 'i');
    expect(rx.test('合同编号 XQ-4792，付款节点')).toBe(true);
    expect(rx.test('旧档案 XQ-47920 已作废')).toBe(false);
    expect(rx.test('合同编号 XQ-4793 验收')).toBe(false);

    const embedded = extractLexicalQuery('帮我确认 XQ-4792 的付款约定');
    expect(embedded.identifiers).toEqual(['xq-4792']);
    expect(embedded.standaloneIdentifier).toBe(false);
    expect(embedded.terms).toContain('付款');
    expect(embedded.terms).toContain('约定');
  });

  test('preserves meaningful 2-character ASCII tokens with word boundaries', () => {
    for (const token of ['PR', 'Q3', 'Go', 'UI', 'AI', 'PG']) {
      const parsed = extractLexicalQuery(token);
      expect(parsed.shortTokens).toContain(token.toLowerCase());
      const rx = new RegExp(parsed.shortTokenPatterns[0]!, 'i');
      expect(rx.test(`负责 Along 的 ${token} 评审`)).toBe(true);
    }
    const pr = extractLexicalQuery('PR');
    expect(pr.exactPhrase).toBeNull();
    const prRx = new RegExp(pr.shortTokenPatterns[0]!, 'i');
    expect(prRx.test('MacBook Pro 外接显示器')).toBe(false);
    expect(prRx.test('负责 PR review')).toBe(true);

    // Common English filler 2-letter words should not create noisy matches or bypass via exactPhrase.
    const filler = extractLexicalQuery('is it in my to do');
    expect(filler.shortTokens).toEqual([]);
    expect(filler.exactPhrase).toBeNull();
  });

  test('tokenizes multi-word Chinese queries into bigrams and filters noisy conversational fillers', () => {
    const parsed = extractLexicalQuery('老王 预算');
    expect(parsed.terms).toContain('老王');
    expect(parsed.terms).toContain('预算');

    const natural = extractLexicalQuery('我喝茶有什么偏好');
    expect(natural.terms).toContain('喝茶');
    expect(natural.terms).toContain('偏好');
    expect(natural.terms).not.toContain('什么');
    expect(natural.terms).not.toContain('有什');

    const negative = extractLexicalQuery('我的汽车车牌号是多少');
    expect(negative.terms).not.toContain('我的');
    expect(negative.terms).not.toContain('多少');
    expect(negative.terms).toContain('汽车');
    expect(negative.terms).toContain('车牌');
  });

  test('handles short single-character or non-standard queries without returning empty unnecessarily', () => {
    const singleWord = extractLexicalQuery('PostgreSQL');
    expect(singleWord.terms).toContain('postgresql');
    expect(singleWord.exactPhrase).toBe('postgresql');
    expect(singleWord.minTermMatches).toBe(1);

    const multiLatin = extractLexicalQuery('manual original phrase');
    expect(multiLatin.minTermMatches).toBe(2);

    const techNoAnswer = extractLexicalQuery('PostgreSQL MVCC 原理是什么');
    expect(techNoAnswer.terms).toEqual(['postgresql', 'mvcc']);
    expect(techNoAnswer.minTermMatches).toBe(2);
  });

  test('splits conversational CJK fillers cleanly, raises minTermMatches on long queries, and normalizes trigger hints', () => {
    const wine = extractLexicalQuery('我平时喜欢喝什么牌子的红酒或者威士忌');
    expect(wine.terms).toContain('红酒');
    expect(wine.terms).toContain('威士');
    expect(wine.terms).not.toContain('我平');
    expect(wine.terms).not.toContain('时喜');
    expect(wine.terms).not.toContain('酒或');
    expect(wine.minTermMatches).toBe(2);

    const plate = extractLexicalQuery('我的汽车车牌号是多少');
    expect(plate.minTermMatches).toBe(2);

    const hints = normalizeTriggerHints([
      '  聚餐点菜  ',
      '饮食忌口',
      '聚餐点菜',
      'a',
      'PR 评审',
      'pr 评审',
      '',
    ]);
    expect(hints).toEqual(['聚餐点菜', '饮食忌口', 'PR 评审']);

    // F8 & R3: single-character conjunctions preserve real CJK compounds while splitting
    // multi-topic joins cleanly so cross-conjunction bigrams never inflate minTermMatches
    for (const word of ['跟进', '求和', '饱和', '和平']) {
      expect(extractLexicalQuery(word).terms).toContain(word);
    }
    expect(extractLexicalQuery('客户跟进记录').terms).toContain('跟进');
    expect(extractLexicalQuery('维护世界和平稳定').terms).toContain('和平');
    expect(extractLexicalQuery('预算或税号')).toMatchObject({
      terms: ['预算', '税号'],
      minTermMatches: 1,
    });
    expect(extractLexicalQuery('预算和税号')).toMatchObject({
      terms: ['预算', '税号'],
      minTermMatches: 1,
    });
    expect(extractLexicalQuery('财务与法务')).toMatchObject({
      terms: ['财务', '法务'],
      minTermMatches: 1,
    });
    expect(extractLexicalQuery('跟进和汇报')).toMatchObject({
      terms: ['跟进', '汇报'],
      minTermMatches: 1,
    });
    expect(extractLexicalQuery('求和或求差')).toMatchObject({
      terms: ['求和', '求差'],
      minTermMatches: 1,
    });

    // Stop-filtered queries keep normalizedQuery for trigger-only recall with no normal terms
    expect(extractLexicalQuery('什么时候')).toMatchObject({
      normalizedQuery: '什么时候',
      exactPhrase: null,
      identifiers: [],
      shortTokens: [],
      terms: [],
    });

    // F4: triggerHintMatches enforces ASCII boundaries while keeping CJK substring matches
    expect(triggerHintMatches('xq-47920 档案', 'XQ-4792')).toBe(false);
    expect(triggerHintMatches('xq-4792 付款', 'XQ-4792')).toBe(true);
    expect(triggerHintMatches('macbook pro', 'PR')).toBe(false);
    expect(triggerHintMatches('pr review', 'PR')).toBe(true);
    expect(triggerHintMatches('google search', 'Go')).toBe(false);
    expect(triggerHintMatches('golang', 'Go')).toBe(false);
    expect(triggerHintMatches('use go backend', 'Go')).toBe(true);
    expect(triggerHintMatches('今晚聚餐点菜有什么忌口', '饮食忌口')).toBe(false);
    expect(triggerHintMatches('今晚聚餐点菜有什么饮食忌口', '饮食忌口')).toBe(true);
  });
});
