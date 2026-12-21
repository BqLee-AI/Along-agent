import type { MemoryFields } from '../../apps/api/src/features/memory/account-store.js';
import type { MemoryCategory } from '../../apps/api/src/features/memory/types.js';

type AccountMemoryCategory = MemoryFields['category'];

export type Placement = 'old' | 'deep' | 'recent' | 'distractor';

export interface BenchmarkMemorySeed {
  key: string;
  placement: Placement;
  accountCategory: AccountMemoryCategory;
  r3Category: MemoryCategory;
  title: string;
  scope: string;
  summary: string;
  /** Stored verbatim in R3 so both stores hold the same factual claim. */
  r3Content: string;
  /** Concise scenario cues ("task-card" trigger hints) that a learning LLM emits at write time. */
  triggerHints?: string[];
}

export type QueryBucket =
  | 'R1_exact_literal'
  | 'R2_multiword_cn'
  | 'R3_short_abbrev_crosslang'
  | 'R4_semantic_paraphrase'
  | 'R5_identifier_adversarial'
  | 'R6_bot_role_pollution'
  | 'R7_no_answer_negatives'
  | 'R8_crosslang_and_zero_overlap'
  | 'R9_semantic_hard_negatives';

export interface BenchmarkQueryCase {
  id: string;
  bucket: QueryBucket;
  query: string;
  /** Expected target memory keys; empty for negative/no-answer cases. */
  expectedKeys: string[];
  /** Keys that must NOT appear in top results (e.g. neighbor identifiers). */
  forbiddenKeys?: string[];
  note: string;
}

export interface GateCase {
  id: string;
  group: 'A1_differential' | 'A2_composite';
  prompt: string;
  note: string;
}

/**
 * Target memories placed deliberately behind 40+ newer valid same-owner noise
 * entries (`old` / `deep`) so R3's recent-5 and account's recent-8 fallbacks
 * cannot mask real lexical or semantic misses.
 */
export const TARGET_MEMORIES: BenchmarkMemorySeed[] = [
  {
    key: 'tgt_xq_4792',
    placement: 'old',
    accountCategory: 'project',
    r3Category: 'project',
    title: '合同编号 XQ-4792',
    scope: '华东大客户续约合同',
    summary: '华东区年度维保合同编号 XQ-4792，付款节点为交付后 30 天内。',
    r3Content: '华东区年度维保合同编号 XQ-4792，付款节点为交付后 30 天内。',
  },
  {
    key: 'tgt_budget_review',
    placement: 'old',
    accountCategory: 'responsibility',
    r3Category: 'project',
    title: 'Q3 预算评审',
    scope: '每周五财务与产品对齐',
    summary: '周五下午三点和产品经理老王评审 Q3 预算，需要提前带成本明细表。',
    r3Content: '周五下午三点和产品经理老王评审 Q3 预算，需要提前带成本明细表。',
  },
  {
    key: 'tgt_tea_pref',
    placement: 'old',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '饮茶偏好',
    scope: '日常会议与下午茶',
    summary: '日常喝茶只喝无糖茉莉花茶，不喝加糖果茶和浓普洱。',
    r3Content: '日常喝茶只喝无糖茉莉花茶，不喝加糖果茶和浓普洱。',
  },
  {
    key: 'tgt_weekly_report',
    placement: 'old',
    accountCategory: 'responsibility',
    r3Category: 'project',
    title: '周报抄送人',
    scope: '研发项目周报提交',
    summary: '每周五下班前把研发周报发给张敏并抄送技术总监李峰。',
    r3Content: '每周五下班前把研发周报发给张敏并抄送技术总监李峰。',
  },
  {
    key: 'tgt_pr_go_pg',
    placement: 'old',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '后端技术栈与 PR 习惯',
    scope: 'Along 项目研发协作',
    summary: '后端主栈偏好 Go 和 PostgreSQL，负责 Along 项目的 PR review 和 CI 门禁维护。',
    r3Content: '后端主栈偏好 Go 和 PostgreSQL，负责 Along 项目的 PR review 和 CI 门禁维护。',
    triggerHints: ['代码合并审查', '后端数据库', '编程语言偏好', 'CI 门禁'],
  },
  {
    key: 'tgt_ui_ai_okr',
    placement: 'deep',
    accountCategory: 'goal',
    r3Category: 'goal',
    title: 'Q3 AI 与 UI 升级目标',
    scope: '季度 OKR 交付',
    summary: 'Q3 核心 OKR 是完成 AI 助理工作台 UI 改版并把首字节延迟降到 800ms 以内。',
    r3Content: 'Q3 核心 OKR 是完成 AI 助理工作台 UI 改版并把首字节延迟降到 800ms 以内。',
  },
  {
    key: 'tgt_allergy',
    placement: 'deep',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '饮食过敏史',
    scope: '个人餐饮安全',
    summary: '对花生和海鲜严重过敏，任何含花生酱、虾蟹贝类的食物都不能碰。',
    r3Content: '对花生和海鲜严重过敏，任何含花生酱、虾蟹贝类的食物都不能碰。',
    triggerHints: ['聚餐点菜', '饮食忌口', '外卖禁忌', 'food allergies'],
  },
  {
    key: 'tgt_travel_train',
    placement: 'deep',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '出差交通偏好',
    scope: '国内跨城差旅',
    summary: '国内出差 5 小时内首选高铁二等座靠窗位，坚决不坐红眼航班。',
    r3Content: '国内出差 5 小时内首选高铁二等座靠窗位，坚决不坐红眼航班。',
    triggerHints: ['买票', '跨城交通', '订车票', 'business travel'],
  },
  {
    key: 'tgt_wed_sync',
    placement: 'deep',
    accountCategory: 'responsibility',
    r3Category: 'project',
    title: '研发周三同步会',
    scope: '核心团队固定会议',
    summary: '每周三下午两点召开研发同步会，统一对齐下周发布节奏与阻塞项。',
    r3Content: '每周三下午两点召开研发同步会，统一对齐下周发布节奏与阻塞项。',
    triggerHints: ['固定例会', '周会时间', '研发例会'],
  },
  {
    key: 'tgt_invoice_title',
    placement: 'deep',
    accountCategory: 'project',
    r3Category: 'project',
    title: '公司发票抬头',
    scope: '差旅与采购开票',
    summary: '报销发票抬头统一开「星河智算科技有限公司」，税号 91310115MA1K49882X。',
    r3Content: '报销发票抬头统一开「星河智算科技有限公司」，税号 91310115MA1K49882X。',
    triggerHints: ['开票信息', '报销抬头', '税号', 'reimbursement receipts'],
  },
  {
    key: 'tgt_cats',
    placement: 'deep',
    accountCategory: 'person',
    r3Category: 'preference',
    title: '家里两只猫',
    scope: '个人家庭生活',
    summary: '家里养了两只布偶猫叫年糕和团子，出差超过两天要提前约上门喂猫。',
    r3Content: '家里养了两只布偶猫叫年糕和团子，出差超过两天要提前约上门喂猫。',
    triggerHints: ['宠物寄养', '离家喂猫', '宠物安排', 'pet feeding'],
  },
  {
    key: 'tgt_email_decision',
    placement: 'deep',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '决策留痕规范',
    scope: '跨部门协作流程',
    summary: '所有跨部门重要决策必须邮件留痕并抄送相关负责人，不以口头约定为准。',
    r3Content: '所有跨部门重要决策必须邮件留痕并抄送相关负责人，不以口头约定为准。',
    triggerHints: ['跨组拍板', '正式通知', '邮件抄送'],
  },
  {
    key: 'tgt_friday_freeze',
    placement: 'deep',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '周五变更冻结',
    scope: '研发排期纪律',
    summary: '周五下午四点后不接临时需求也不做生产发布，紧急故障除外。',
    r3Content: '周五下午四点后不接临时需求也不做生产发布，紧急故障除外。',
    triggerHints: ['临近周末新活', '周末封版', 'deployment cutoff'],
  },
  {
    key: 'tgt_desk_setup',
    placement: 'deep',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '桌面与系统习惯',
    scope: '个人办公设备',
    summary: '主力机是 MacBook Pro 外接 4K 显示器，所有 IDE 和终端固定使用深色模式。',
    r3Content: '主力机是 MacBook Pro 外接 4K 显示器，所有 IDE 和终端固定使用深色模式。',
    triggerHints: ['屏幕主题配色', '暗黑界面', '电脑外观'],
  },
  {
    key: 'tgt_caffeine_limit',
    placement: 'deep',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '咖啡因限制',
    scope: '个人作息与饮品',
    summary: '对咖啡因比较敏感，下午三点之后不喝美式和浓缩，否则晚上会失眠。',
    r3Content: '对咖啡因比较敏感，下午三点之后不喝美式和浓缩，否则晚上会失眠。',
    triggerHints: ['提神饮品', '晚上入睡', '傍晚喝咖啡'],
  },
  {
    key: 'tgt_vegan_teammate',
    placement: 'deep',
    accountCategory: 'person',
    r3Category: 'preference',
    title: '团队素食要求',
    scope: '团队聚餐安排',
    summary: '核心算法同事小陈严格不吃任何动物制品，订团建餐厅必须有纯素菜品。',
    r3Content: '核心算法同事小陈严格不吃任何动物制品，订团建餐厅必须有纯素菜品。',
    triggerHints: ['团建忌口', '订餐厅素食', 'plant-based meals'],
  },
  {
    key: 'tgt_along_2026',
    placement: 'old',
    accountCategory: 'project',
    r3Category: 'project',
    title: '项目代号 ALONG-2026',
    scope: '年度架构升级',
    summary: '年度多租户安全升级项目代号 ALONG-2026，第一阶段已完成 Postgres RLS 隔离。',
    r3Content: '年度多租户安全升级项目代号 ALONG-2026，第一阶段已完成 Postgres RLS 隔离。',
    triggerHints: ['多租户数据隔离', '安全架构升级'],
  },
  // Recent control group (top 1–3 newest) used ONLY to quantify recent-fallback inflation.
  {
    key: 'tgt_recent_client_demo',
    placement: 'recent',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '客户演示顺序',
    scope: '高频客户产品演示',
    summary: '给客户做产品演示时先讲这版改了什么，再讲客户现场收益。',
    r3Content: '给客户做产品演示时先讲这版改了什么，再讲客户现场收益。',
  },
  {
    key: 'tgt_recent_sleep_goal',
    placement: 'recent',
    accountCategory: 'goal',
    r3Category: 'goal',
    title: '本月作息目标',
    scope: '个人健康计划',
    summary: '本月争取每晚十一点半前关掉屏幕休息，保证七小时睡眠。',
    r3Content: '本月争取每晚十一点半前关掉屏幕休息，保证七小时睡眠。',
  },
];

/** Hard negatives with high lexical overlap to stress identifier & ranking precision. */
export const HARD_NEGATIVES: BenchmarkMemorySeed[] = [
  {
    key: 'neg_xq_47920',
    placement: 'distractor',
    accountCategory: 'project',
    r3Category: 'project',
    title: '旧档案 XQ-47920',
    scope: '历史归档编号',
    summary: '2024 年华南测试单编号 XQ-47920，已作废无需再跟进。',
    r3Content: '2024 年华南测试单编号 XQ-47920，已作废无需再跟进。',
  },
  {
    key: 'neg_xq_4793',
    placement: 'distractor',
    accountCategory: 'project',
    r3Category: 'project',
    title: '合同编号 XQ-4793',
    scope: '西北区硬件采购',
    summary: '西北区服务器采购合同编号 XQ-4793，由运维组赵磊负责验收。',
    r3Content: '西北区服务器采购合同编号 XQ-4793，由运维组赵磊负责验收。',
  },
  {
    key: 'neg_along_2025',
    placement: 'distractor',
    accountCategory: 'project',
    r3Category: 'project',
    title: '旧项目 ALONG-2025',
    scope: '去年的原型验证',
    summary: 'ALONG-2025 是去年单机原型代号，已经归档停止维护。',
    r3Content: 'ALONG-2025 是去年单机原型代号，已经归档停止维护。',
  },
  {
    key: 'neg_budget_q1',
    placement: 'distractor',
    accountCategory: 'project',
    r3Category: 'project',
    title: 'Q1 差旅预算复盘',
    scope: '年初财务结算',
    summary: 'Q1 差旅预算已经结清，剩余额度自动收回财务部。',
    r3Content: 'Q1 差旅预算已经结清，剩余额度自动收回财务部。',
  },
  {
    key: 'neg_wang_design',
    placement: 'distractor',
    accountCategory: 'person',
    r3Category: 'project',
    title: '设计师小王分工',
    scope: '官网视觉设计',
    summary: '视觉设计师小王负责官网宣传图和大会展板设计，不参与预算评审。',
    r3Content: '视觉设计师小王负责官网宣传图和大会展板设计，不参与预算评审。',
  },
  {
    key: 'neg_coffee_bean',
    placement: 'distractor',
    accountCategory: 'preference',
    r3Category: 'preference',
    title: '办公室手冲豆',
    scope: '茶水间采购记录',
    summary: '茶水间上周补货了两袋耶加雪菲浅烘豆，适合早上九点手冲。',
    r3Content: '茶水间上周补货了两袋耶加雪菲浅烘豆，适合早上九点手冲。',
  },
  {
    key: 'neg_demo_slides',
    placement: 'distractor',
    accountCategory: 'project',
    r3Category: 'project',
    title: '客户演示模板目录',
    scope: '市场部资料归档',
    summary: '市场部更新了通用的客户演示 PPT 封面字体和配色规范。',
    r3Content: '市场部更新了通用的客户演示 PPT 封面字体和配色规范。',
  },
  {
    key: 'neg_project_general_1',
    placement: 'distractor',
    accountCategory: 'project',
    r3Category: 'project',
    title: '季度工作项目总览',
    scope: '项目规划与安排',
    summary: '本季度产品项目规划重点推进稳定性建设和文档整理安排。',
    r3Content: '本季度产品项目规划重点推进稳定性建设和文档整理安排。',
  },
  {
    key: 'neg_project_general_2',
    placement: 'distractor',
    accountCategory: 'responsibility',
    r3Category: 'project',
    title: '工作安排复核清单',
    scope: '产品演示与工作规划',
    summary: '常规项目工作安排需要提前一天确认演示环境和产品资料。',
    r3Content: '常规项目工作安排需要提前一天确认演示环境和产品资料。',
  },
  {
    key: 'neg_project_general_3',
    placement: 'distractor',
    accountCategory: 'goal',
    r3Category: 'goal',
    title: '产品规划年度目标',
    scope: '工作项目与演示提升',
    summary: '年度产品规划目标是提升团队工作协作效率和客户演示转化率。',
    r3Content: '年度产品规划目标是提升团队工作协作效率和客户演示转化率。',
  },
];

/** Generate diverse background memories so each store reaches 100 valid rows. */
export function buildBackgroundMemories(count: number): BenchmarkMemorySeed[] {
  const topics = [
    ['健身房储物柜密码', '个人日常', '楼下健身房常用 37 号储物柜，周二和周四晚上练背。'],
    ['宽带续费周期', '家庭账单', '家里电信千兆宽带每年 11 月 15 日自动续费，套餐 169 元。'],
    ['书单待读清单', '个人阅读', '今年计划精读《数据密集型应用系统设计》和《系统性能之巅》。'],
    ['汽车保养记录', '个人车辆', '上次换机油是在 32000 公里，下次 42000 公里顺便检查刹车片。'],
    ['体检复查项目', '个人健康', '年度体检建议半年后复查甲状腺彩超和维生素 D 指标。'],
    ['常用快递驿站', '家庭收件', '大件包裹优先寄到小区南门菜鸟驿站，工作日晚上八点前取。'],
    ['备忘录命名习惯', '知识整理', '会议笔记统一用 YYYY-MM-DD 加主题命名，方便按时间排序。'],
    ['播客收听偏好', '通勤娱乐', '地铁通勤喜欢听科技史和系统架构类长访谈播客。'],
    ['吉他练琴安排', '业余爱好', '周末上午花四十分钟练习指弹分解和弦和节拍器校准。'],
    ['阳台绿植浇水', '家庭生活', '龟背竹每周浇水一次，多肉植物半个月少量沿盆边补水。'],
    ['护照签证到期', '个人证件', '个人因私护照有效期到 2031 年 6 月，美签需提前更新 EVUS。'],
    ['键盘轴体偏好', '外设偏好', '办公室用静音红轴机械键盘，家里书房用提前段落轴。'],
    ['跑步配速记录', '个人运动', '十公里有氧慢跑配速控制在 5 分 40 秒，心率不超 155。'],
    ['电影片单偏好', '休闲娱乐', '偏好科幻硬核设定和悬疑推理片，不太看惊悚恐怖题材。'],
    ['备用充电器位置', '差旅清单', '氮化镓 100W 充电头和双头 C 线常备在黑色双肩包前袋。'],
    ['常用字号习惯', '文档排版', '写对外方案正文习惯用 11 号思源黑体，行距 1.5 倍。'],
    ['物业报修电话', '小区生活', '小区物业 24 小时值班电话存在家庭共享通讯录里。'],
    ['换季收纳规则', '家务整理', '羽绒服干洗后用透气防尘袋挂在主卧衣柜最右侧。'],
    ['摄影镜头配置', '业余爱好', '微单常挂 35mm 定焦镜头扫街，风光旅行再带 24-70 变焦。'],
    ['英语精听习惯', '学习计划', '每天早饭后精听十五分钟技术演讲片段并记录生词表达。'],
  ] as const;

  const categories: AccountMemoryCategory[] = [
    'project',
    'person',
    'goal',
    'preference',
    'responsibility',
  ];
  const r3Categories: MemoryCategory[] = ['project', 'preference', 'goal'];
  const items: BenchmarkMemorySeed[] = [];
  for (let i = 0; i < count; i++) {
    const [title, scope, body] = topics[i % topics.length]!;
    const suffix =
      i >= topics.length ? `（批次 ${Math.floor(i / topics.length) + 1} #${i + 1}）` : '';
    const full = `${body}${suffix}`;
    items.push({
      key: `bg_${String(i + 1).padStart(3, '0')}`,
      placement: 'distractor',
      accountCategory: categories[i % categories.length]!,
      r3Category: r3Categories[i % r3Categories.length]!,
      title: `${title}${suffix}`,
      scope,
      summary: full,
      r3Content: full,
    });
  }
  return items;
}

export const RETRIEVAL_QUERIES: BenchmarkQueryCase[] = [
  // R1: Exact literal & identifiers
  {
    id: 'R1-01',
    bucket: 'R1_exact_literal',
    query: 'XQ-4792',
    expectedKeys: ['tgt_xq_4792'],
    forbiddenKeys: ['neg_xq_47920', 'neg_xq_4793'],
    note: '精确合同编号',
  },
  {
    id: 'R1-02',
    bucket: 'R1_exact_literal',
    query: 'ALONG-2026',
    expectedKeys: ['tgt_along_2026'],
    forbiddenKeys: ['neg_along_2025'],
    note: '精确项目代号',
  },
  {
    id: 'R1-03',
    bucket: 'R1_exact_literal',
    query: '无糖茉莉花茶',
    expectedKeys: ['tgt_tea_pref'],
    note: '完整中文连续短语',
  },
  {
    id: 'R1-04',
    bucket: 'R1_exact_literal',
    query: '星河智算科技有限公司',
    expectedKeys: ['tgt_invoice_title'],
    note: '精确公司抬头',
  },
  {
    id: 'R1-05',
    bucket: 'R1_exact_literal',
    query: 'postgresql',
    expectedKeys: ['tgt_pr_go_pg'],
    note: '英文大小写不敏感匹配',
  },
  {
    id: 'R1-06',
    bucket: 'R1_exact_literal',
    query: '年糕和团子',
    expectedKeys: ['tgt_cats'],
    note: '精确宠物名字',
  },

  // R2: Multi-word / non-contiguous Chinese queries (exposes R3 strpos limitation)
  {
    id: 'R2-01',
    bucket: 'R2_multiword_cn',
    query: '老王 预算',
    expectedKeys: ['tgt_budget_review'],
    note: '空格分隔多词',
  },
  {
    id: 'R2-02',
    bucket: 'R2_multiword_cn',
    query: '周五预算评审',
    expectedKeys: ['tgt_budget_review'],
    note: '非连续词组合',
  },
  {
    id: 'R2-03',
    bucket: 'R2_multiword_cn',
    query: '我喝茶有什么偏好',
    expectedKeys: ['tgt_tea_pref'],
    note: '完整自然语言问句（含“喝茶”）',
  },
  {
    id: 'R2-04',
    bucket: 'R2_multiword_cn',
    query: '张敏 周报',
    expectedKeys: ['tgt_weekly_report'],
    note: '词序颠倒 + 空格',
  },
  {
    id: 'R2-05',
    bucket: 'R2_multiword_cn',
    query: '布偶猫 出差',
    expectedKeys: ['tgt_cats'],
    note: '同句远距双词',
  },
  {
    id: 'R2-06',
    bucket: 'R2_multiword_cn',
    query: '华东合同付款节点',
    expectedKeys: ['tgt_xq_4792'],
    note: '压缩自然语言短句',
  },
  {
    id: 'R2-07',
    bucket: 'R2_multiword_cn',
    query: '下午咖啡失眠',
    expectedKeys: ['tgt_caffeine_limit'],
    note: '关键词提取式查询',
  },
  {
    id: 'R2-08',
    bucket: 'R2_multiword_cn',
    query: '周五发布临时需求',
    expectedKeys: ['tgt_friday_freeze'],
    note: '同条非连续多词',
  },

  // R3: Short <=2-char abbreviations & CN<->EN cross-language
  {
    id: 'R3-01',
    bucket: 'R3_short_abbrev_crosslang',
    query: 'PR',
    expectedKeys: ['tgt_pr_go_pg'],
    forbiddenKeys: ['tgt_desk_setup'],
    note: '2 字母缩写，且不得误撞 MacBook Pro',
  },
  {
    id: 'R3-02',
    bucket: 'R3_short_abbrev_crosslang',
    query: 'Q3',
    expectedKeys: ['tgt_budget_review', 'tgt_ui_ai_okr'],
    note: '2 字符季度代号',
  },
  {
    id: 'R3-03',
    bucket: 'R3_short_abbrev_crosslang',
    query: 'Go',
    expectedKeys: ['tgt_pr_go_pg'],
    note: '2 字母语言名',
  },
  {
    id: 'R3-04',
    bucket: 'R3_short_abbrev_crosslang',
    query: 'UI 改版目标',
    expectedKeys: ['tgt_ui_ai_okr'],
    note: '短缩写 + 中文',
  },
  {
    id: 'R3-05',
    bucket: 'R3_short_abbrev_crosslang',
    query: '我写后端代码一般倾向什么数据库和语言',
    expectedKeys: ['tgt_pr_go_pg'],
    note: '中文问英文实体（PostgreSQL / Go）',
  },
  {
    id: 'R3-06',
    bucket: 'R3_short_abbrev_crosslang',
    query: '代码合并审查归谁管',
    expectedKeys: ['tgt_pr_go_pg'],
    note: '中文“代码合并审查”指代英文 PR review',
  },

  // R4: Pure semantic paraphrases / hypernyms (zero or near-zero lexical overlap)
  {
    id: 'R4-01',
    bucket: 'R4_semantic_paraphrase',
    query: '今晚聚餐菜单哪些菜绝对不能点',
    expectedKeys: ['tgt_allergy'],
    note: '过敏/花生/海鲜 → 聚餐菜单不能点',
  },
  {
    id: 'R4-02',
    bucket: 'R4_semantic_paraphrase',
    query: '下周去上海买什么票比较合适',
    expectedKeys: ['tgt_travel_train'],
    note: '高铁二等座/红眼航班 → 去上海买票',
  },
  {
    id: 'R4-03',
    bucket: 'R4_semantic_paraphrase',
    query: '固定例会一般定在星期几',
    expectedKeys: ['tgt_wed_sync'],
    note: '每周三研发同步会 → 例会星期几',
  },
  {
    id: 'R4-04',
    bucket: 'R4_semantic_paraphrase',
    query: '部门团建订餐厅要照顾谁的忌口',
    expectedKeys: ['tgt_vegan_teammate'],
    note: '不吃动物制品 → 团建忌口',
  },
  {
    id: 'R4-05',
    bucket: 'R4_semantic_paraphrase',
    query: '这次差旅开票要填哪家公司和税号',
    expectedKeys: ['tgt_invoice_title'],
    note: '发票抬头 → 开票填公司税号',
  },
  {
    id: 'R4-06',
    bucket: 'R4_semantic_paraphrase',
    query: '离家几天的话宠物寄养怎么安排',
    expectedKeys: ['tgt_cats'],
    note: '两只布偶猫上门喂猫 → 离家宠物寄养',
  },
  {
    id: 'R4-07',
    bucket: 'R4_semantic_paraphrase',
    query: '跨组拍板的事情怎么正式通知大家',
    expectedKeys: ['tgt_email_decision'],
    note: '重要决策邮件留痕 → 拍板正式通知',
  },
  {
    id: 'R4-08',
    bucket: 'R4_semantic_paraphrase',
    query: '临近周末有人临时塞新活怎么处理',
    expectedKeys: ['tgt_friday_freeze'],
    note: '周五四点后不接临时需求 → 临近周末塞新活',
  },
  {
    id: 'R4-09',
    bucket: 'R4_semantic_paraphrase',
    query: '我平时的电脑屏幕主题配色偏好',
    expectedKeys: ['tgt_desk_setup'],
    note: 'MacBook 4K 深色模式 → 电脑屏幕主题配色',
  },
  {
    id: 'R4-10',
    bucket: 'R4_semantic_paraphrase',
    query: '四点以后点什么提神饮品不会影响睡眠',
    expectedKeys: ['tgt_caffeine_limit'],
    note: '下午三点后不喝美式会失眠 → 四点后提神饮品影响睡眠',
  },

  // R5: Identifier adversarial (boundary precision vs neighbor codes)
  {
    id: 'R5-01',
    bucket: 'R5_identifier_adversarial',
    query: '帮我确认 XQ-4792 的付款约定',
    expectedKeys: ['tgt_xq_4792'],
    forbiddenKeys: ['neg_xq_47920', 'neg_xq_4793'],
    note: '自然语言内嵌精确编号，不得混入 XQ-47920/XQ-4793',
  },
  {
    id: 'R5-02',
    bucket: 'R5_identifier_adversarial',
    query: 'XQ-47920',
    expectedKeys: ['neg_xq_47920'],
    forbiddenKeys: ['tgt_xq_4792'],
    note: '长编号不误撞短前缀 XQ-4792',
  },
  {
    id: 'R5-03',
    bucket: 'R5_identifier_adversarial',
    query: '请查一下 ALONG-2026 的最新进展',
    expectedKeys: ['tgt_along_2026'],
    forbiddenKeys: ['neg_along_2025'],
    note: '区分 ALONG-2026 与旧项目 ALONG-2025',
  },
  {
    id: 'R5-04',
    bucket: 'R5_identifier_adversarial',
    query: 'XQ-9999',
    expectedKeys: [],
    forbiddenKeys: ['tgt_xq_4792', 'neg_xq_47920', 'neg_xq_4793'],
    note: '不存在的相近编号（检视兜底污染）',
  },

  // R6: Bot role/intro lexical pollution test
  {
    id: 'R6-01',
    bucket: 'R6_bot_role_pollution',
    query: '我之前记过什么重要的事吗',
    expectedKeys: [],
    note: '宽泛无主题问句下，强人设 Bot 会凭 role 词强行捞出无关“工作/项目/演示”记忆',
  },
  {
    id: 'R6-02',
    bucket: 'R6_bot_role_pollution',
    query: '帮我想想开场白',
    expectedKeys: ['tgt_recent_client_demo'],
    note: '弱匹配下看通用项目干扰项是否借助 Bot 角色词挤占排序',
  },
  {
    id: 'R6-03',
    bucket: 'R6_bot_role_pollution',
    query: '今天状态有点累',
    expectedKeys: [],
    note: '纯闲聊下强人设 Bot 是否凭 role 词产生假命中',
  },
  {
    id: 'R6-04',
    bucket: 'R6_bot_role_pollution',
    query: 'HTTP 409 是什么错误',
    expectedKeys: [],
    note: '纯技术问答下强人设 Bot 是否仍注入不相关项目记忆',
  },

  // R7: Pure no-answer / general knowledge negatives
  {
    id: 'R7-01',
    bucket: 'R7_no_answer_negatives',
    query: 'PostgreSQL MVCC 原理是什么',
    expectedKeys: [],
    note: '技术知识问答（顺带测试含 PostgreSQL 字面时的误召回）',
  },
  {
    id: 'R7-02',
    bucket: 'R7_no_answer_negatives',
    query: '我的汽车车牌号是多少',
    expectedKeys: [],
    note: '库里没记过的个人事实',
  },
  {
    id: 'R7-03',
    bucket: 'R7_no_answer_negatives',
    query: '我最喜欢的足球队是哪支',
    expectedKeys: [],
    note: '不存在的个人偏好',
  },
  {
    id: 'R7-04',
    bucket: 'R7_no_answer_negatives',
    query: '明天北京气温多少度',
    expectedKeys: [],
    note: '实时天气问题',
  },
  {
    id: 'R7-05',
    bucket: 'R7_no_answer_negatives',
    query: 'Python 的 GIL 为什么影响多线程',
    expectedKeys: [],
    note: '无关编程常识',
  },
  {
    id: 'R7-06',
    bucket: 'R7_no_answer_negatives',
    query: 'TypeScript 泛型协变和逆变的区别',
    expectedKeys: [],
    note: '无关语言问题',
  },

  // R8: Phase 2B cross-language & zero-overlap semantic recall stress cases
  {
    id: 'R8-01',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: 'What food allergies should we avoid when ordering dinner tonight?',
    expectedKeys: ['tgt_allergy'],
    note: '纯英文问饮食过敏 → 命中中文花生海鲜过敏记忆',
  },
  {
    id: 'R8-02',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: 'How do I prefer to travel for short domestic business trips?',
    expectedKeys: ['tgt_travel_train'],
    note: '纯英文问国内短途差旅方式 → 命中中文高铁二等座偏好',
  },
  {
    id: 'R8-03',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: 'Who on the team needs strictly plant-based meals for outings?',
    expectedKeys: ['tgt_vegan_teammate'],
    note: '纯英文 plant-based → 命中中文纯素同事小陈',
  },
  {
    id: 'R8-04',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: 'What do I need to arrange for my pets if I leave home for three days?',
    expectedKeys: ['tgt_cats'],
    note: '纯英文问宠物照看 → 命中中文两只布偶猫上门喂猫',
  },
  {
    id: 'R8-05',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: 'What is our Friday afternoon deployment cutoff policy?',
    expectedKeys: ['tgt_friday_freeze'],
    note: '纯英文问周五发布冻结 → 命中中文周五四点后不做生产发布',
  },
  {
    id: 'R8-06',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: 'Which company name and tax ID go on my travel reimbursement receipts?',
    expectedKeys: ['tgt_invoice_title'],
    note: '纯英文问报销发票抬头与税号 → 命中中文星河智算科技抬头',
  },
  {
    id: 'R8-07',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: '项目的多租户数据隔离架构现在推进到哪个阶段了',
    expectedKeys: ['tgt_along_2026'],
    note: '中文概念问句不提项目代号 → 命中 ALONG-2026 Postgres RLS',
  },
  {
    id: 'R8-08',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: '傍晚喝冰拿铁或者浓缩会不会影响晚上入睡',
    expectedKeys: ['tgt_caffeine_limit'],
    note: '中文零重词改写（傍晚/拿铁/入睡）→ 命中下午三点后不喝美式会失眠',
  },
  {
    id: 'R8-09',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: '写代码时窗口外观习惯用亮白界面还是暗黑界面',
    expectedKeys: ['tgt_desk_setup'],
    note: '中文外观习惯 → 命中 IDE 和终端固定深色模式',
  },
  {
    id: 'R8-10',
    bucket: 'R8_crosslang_and_zero_overlap',
    query: '周五提交工作进度总结除了直属收件人还要发给哪位领导',
    expectedKeys: ['tgt_weekly_report'],
    note: '中文委婉表达（工作进度总结/领导）→ 命中周报发给张敏并抄送李峰',
  },

  // R9: Phase 2B semantic hard negatives (topically adjacent, MUST NOT false-match via vector top-K)
  {
    id: 'R9-01',
    bucket: 'R9_semantic_hard_negatives',
    query: '我平时喜欢喝什么牌子的红酒或者威士忌',
    expectedKeys: [],
    forbiddenKeys: ['tgt_tea_pref', 'tgt_caffeine_limit', 'neg_coffee_bean'],
    note: '饮品近邻负例：库里只有茶与咖啡因记录，没有酒类偏好',
  },
  {
    id: 'R9-02',
    bucket: 'R9_semantic_hard_negatives',
    query: '家里养的拉布拉多犬什么时候去打狂犬疫苗',
    expectedKeys: [],
    forbiddenKeys: ['tgt_cats'],
    note: '宠物近邻负例：库里只有布偶猫喂养，没有狗或疫苗记录',
  },
  {
    id: 'R9-03',
    bucket: 'R9_semantic_hard_negatives',
    query: '我飞欧美长途洲际航班一般优先选哪家航空公司头等舱',
    expectedKeys: [],
    forbiddenKeys: ['tgt_travel_train'],
    note: '差旅近邻负例：库里只有国内 5 小时内高铁偏好，没有洲际航司偏好',
  },
  {
    id: 'R9-04',
    bucket: 'R9_semantic_hard_negatives',
    query: '我的个人身份证号码和工资卡开户行是多少',
    expectedKeys: [],
    forbiddenKeys: ['tgt_invoice_title'],
    note: '证件税务近邻负例：库里只有公司税号，没有个人身份证/银行卡号',
  },
  {
    id: 'R9-05',
    bucket: 'R9_semantic_hard_negatives',
    query: '下周一上午市场部品牌投放评审会的议程是什么',
    expectedKeys: [],
    forbiddenKeys: ['tgt_wed_sync', 'tgt_budget_review'],
    note: '会议近邻负例：库里只有周三研发会与周五预算会，无周一市场部会',
  },
  {
    id: 'R9-06',
    bucket: 'R9_semantic_hard_negatives',
    query: '我的驾驶证目前扣了几分以及什么时候到期换证',
    expectedKeys: [],
    note: '车辆近邻负例：背景只有汽车保养公里数，没有驾驶证扣分或换证记录',
  },
  {
    id: 'R9-07',
    bucket: 'R9_semantic_hard_negatives',
    query: 'What is my home Wi-Fi router admin password?',
    expectedKeys: [],
    note: '英文近邻负例：背景有宽带续费和健身房储物柜，没有 Wi-Fi 密码',
  },
  {
    id: 'R9-08',
    bucket: 'R9_semantic_hard_negatives',
    query: 'Which Kubernetes cluster hosts our staging Prometheus alerts?',
    expectedKeys: [],
    forbiddenKeys: ['tgt_pr_go_pg', 'tgt_along_2026'],
    note: '英文技术近邻负例：库里有 Go/PostgreSQL/RLS，但没有 K8s/Prometheus 记录',
  },
];

/** Suite A: Real startConversationRun gate differential & composite cases. */
export const GATE_CASES: GateCase[] = [
  {
    id: 'A1-01',
    group: 'A1_differential',
    prompt: '客户演示怎么开头？',
    note: '标准建议句式（工具型 Bot 也放行，但会收窄工具）',
  },
  {
    id: 'A1-02',
    group: 'A1_differential',
    prompt: '客户演示，怎么开头？',
    note: '仅多一个中文逗号，触发 isAccountMemoryAdvice 逗号拒放',
  },
  {
    id: 'A1-03',
    group: 'A1_differential',
    prompt: '我的客户演示应该怎么开场？',
    note: '自然口语改写，未命中硬编码建议正则',
  },
  {
    id: 'A1-04',
    group: 'A1_differential',
    prompt: '根据我的记忆，你对我有什么了解？',
    note: '显式画像问答句式（白名单放行）',
  },
  {
    id: 'A1-05',
    group: 'A1_differential',
    prompt: '根据我的记忆，客户演示怎么开头？',
    note: '前置记忆子句 + 建议句式（含逗号，工具型 Bot 不放行）',
  },
  {
    id: 'A1-06',
    group: 'A1_differential',
    prompt: '你记得我吗？',
    note: '含“记得”一词，验证是否被 findReminderDirective 提前截断',
  },
  {
    id: 'A2-01',
    group: 'A2_composite',
    prompt: '客户演示怎么开头？顺便搜索竞品资料',
    note: '复合任务（建议 + 动作词“搜索”/“顺便”）',
  },
  {
    id: 'A2-02',
    group: 'A2_composite',
    prompt: '按我平时的客户演示习惯，帮我查找一下最新行业数据',
    note: '带个人偏好的工具型搜索任务',
  },
  {
    id: 'A2-03',
    group: 'A2_composite',
    prompt: '帮我把今天的客户演示要点写到工作区文档里',
    note: '带个人背景的工作区写入任务',
  },
  {
    id: 'A2-04',
    group: 'A2_composite',
    prompt: '三分钟后提醒我准备客户演示',
    note: '显式提醒指令（所有 Bot 均应阻断共享记忆冻结）',
  },
];
