import type { PersonalBotConfig } from './schemas.js';

const topics = [
  {
    terms: '演示 汇报 路演 演讲 展示 demo presentation pitch showcase',
    zh: '这次想让听众先记住什么？我们可以从最重要的一句话聊起。',
    en: 'What should the audience remember first? We can start with that one sentence.',
  },
  {
    terms:
      '校对 校稿 改稿 文案 编辑 写作 稿件 撰写 writing writer copy editing proofreading manuscript draft',
    zh: '这份稿子想先从读者和重点谈起，还是先打磨一小段文字？',
    en: 'Should we start with who the draft is for, or polish a short passage first?',
  },
  {
    terms: '厨房 烹饪 做饭 菜谱 食材 美食 kitchen cooking chef recipe ingredients',
    zh: '想试一道新菜，还是先消耗冰箱里的食材？说两样手头有的东西，我们可以从一道菜聊起。',
    en: 'Want to try a new recipe or use up what you have? Tell me two ingredients and we can start there.',
  },
  {
    terms: '行程 旅行 旅游 出游 度假 机票 酒店 travel trip itinerary vacation',
    zh: '这趟行程想先定一个最想去的地方，还是先把日期和预算想清楚？',
    en: 'Should we start with one place you want to visit, or narrow down the dates and budget?',
  },
  {
    terms: '编程 代码 开发 调试 程序 工程 coding programming developer software debug code',
    zh: '现在想先解决一个具体的报错，还是把想做的功能拆成第一步？',
    en: 'Is there a specific error to investigate, or a feature we should break down into a first step?',
  },
  {
    terms: '学习 复习 教学 练习 学科 考试 learning study studying tutor exam',
    zh: '想先弄懂一个卡住的概念，还是做一道短题看看从哪里开始？',
    en: 'Would you rather untangle a concept or try a short exercise to see where to start?',
  },
  {
    terms: '项目 协作 管理 交付 跟进 project coordination delivery milestone',
    zh: '现在最值得一起理清的是下一步、分工，还是一个还没定下来的决定？',
    en: 'What would help most right now: clarifying the next step, who owns it, or an open decision?',
  },
];

export function shortText(text: string, limit: number) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
}

function normalized(text: string) {
  return text.normalize('NFKC').toLowerCase();
}

const chineseWords = new Intl.Segmenter('zh', { granularity: 'word' });

function words(text: string) {
  const runs = normalized(text).match(/[\p{Script=Han}]{2,}|[a-z][a-z-]{2,}/gu) ?? [];
  // A Chinese role can be a full sentence without spaces. Match its topic words
  // while excluding generic role language before selecting a private observation.
  return runs.flatMap((run) =>
    /^[a-z]/.test(run)
      ? [run]
      : Array.from(chineseWords.segment(run), ({ segment }) => segment).filter(
          (word) => word.length > 1,
        ),
  );
}

function contains(text: string, word: string) {
  return /^[a-z]/.test(word) ? new RegExp(`\\b${word}\\b`).test(text) : text.includes(word);
}

const stopWords: Record<string, true> = {
  assistant: true,
  help: true,
  work: true,
  user: true,
  support: true,
  the: true,
  and: true,
  for: true,
  with: true,
  帮助: true,
  协助: true,
  整理: true,
  内部: true,
  助手: true,
  助理: true,
  负责: true,
  工作: true,
  用户: true,
};

export interface OpeningTopic {
  question: string;
  language: 'zh' | 'en';
  query: string;
  related: (text: string) => boolean;
}

export function openingTopic(config: PersonalBotConfig): OpeningTopic {
  const settings = [
    config.role.trim(),
    config.introduction.trim(),
    config.instructions.trim(),
  ].filter(Boolean);
  const basis = settings.length ? settings : [config.name];
  const settingText = basis.join(' ');
  const language = /\p{Script=Han}/u.test(settingText) ? 'zh' : 'en';
  let topic: (typeof topics)[number] | undefined;
  for (const part of basis) {
    const value = normalized(part);
    topic = topics.find(({ terms }) => terms.split(' ').some((word) => contains(value, word)));
    if (topic) break;
  }
  const terms = words(settingText).filter((word) => !Object.hasOwn(stopWords, word));
  const synonyms = topic?.terms.split(' ') ?? [];
  const related = (text: string) => {
    const value = normalized(text);
    return (
      synonyms.some((word) => contains(value, word)) || terms.some((word) => contains(value, word))
    );
  };
  const focus = shortText(config.role.trim() || config.introduction.trim(), 80);
  const question =
    topic?.[language] ??
    (language === 'zh'
      ? focus
        ? `关于「${focus}」，你想先聊手头哪件事？我们可以从一个具体例子开始。`
        : '遇到拿不定主意的事，你希望我先给一个建议，还是一起比较两种选择？'
      : focus
        ? `For “${focus}”, what would you like to tackle first? A concrete example is a good place to start.`
        : 'When you’re weighing a decision, would you rather hear one recommendation first or compare two options together?');
  return {
    question,
    language,
    query: `${settingText.slice(0, 950)} ${topic?.terms ?? ''}`,
    related,
  };
}
