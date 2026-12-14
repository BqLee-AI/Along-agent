---
version: alpha
name: Along
description: Along Web 应用的视觉与排版规范。
omitted:
  - section: spacing
    reason: 布局尺寸在 Layout 和 Components 中按使用场景说明。
---

# Along Web 设计规范

## Overview

适用于整个 Along Web 应用。对话优先呈现消息内容，工作区优先呈现条目和操作，账户页优先呈现表单。用实色底、细分隔线和留白组织层级，组件复用 LumenUI。

## Colors

```yaml
colors:
  primary: '#1f6f4a'
  on-primary: '#ffffff'
  surface: '#ffffff'
  on-surface: '#242925'
  dark:
    primary: '#a4dfc5'
    on-primary: '#193529'
    surface: '#212121'
    on-surface: '#ededed'
```

根级颜色是浅色主题的取值，`dark` 组给出深色主题的对应值。共享 CSS 定义两种主题的底色、前景色和辅助文字色。`@src/app/globals.css`

| 元素           | 主题变量                                  | 用途                                                 |
| -------------- | ----------------------------------------- | ---------------------------------------------------- |
| 对话画布       | `--background`                            | 平整的阅读背景                                       |
| 侧栏           | `--along-sidebar`、`--separator`          | 用底色和细线划分导航与正文                           |
| 侧栏选中项     | `--secondary`、`--foreground`             | 用低对比底色和适度字重标识当前位置                   |
| 正文与辅助文字 | `--foreground`、`--muted-foreground`      | 区分消息正文、分组标题和提示文字                     |
| 用户消息       | `--along-user-bubble`                     | 给右侧消息提供轻微底色                               |
| 输入框         | `--surface`、`--border`、`--foreground`   | 实色面板、细边框和键盘聚焦时的中性色边框             |
| 工具与发送     | `--muted`、`--foreground`、`--background` | 工具用低强调底色，发送用前景色作实底、画布色作图标色 |

## Typography

按阅读任务选择文字角色。字号以浏览器默认根字号 16px 为换算基准，代码使用 `rem` 随字号设置缩放。应用通过 `type-*` 工具类调用这些样式。

```yaml
typography:
  headline-lg: { fontSize: 2rem, lineHeight: 2.5rem, fontWeight: 600 }
  headline-md: { fontSize: 1.5rem, lineHeight: 2rem, fontWeight: 600 }
  title-lg: { fontSize: 1.25rem, lineHeight: 1.75rem, fontWeight: 600 }
  title-md: { fontSize: 1rem, lineHeight: 1.5rem, fontWeight: 600 }
  title-sm: { fontSize: 0.875rem, lineHeight: 1.25rem, fontWeight: 600 }
  body-lg: { fontSize: 1rem, lineHeight: 1.75rem, fontWeight: 400 }
  body-md: { fontSize: 0.875rem, lineHeight: 1.5rem, fontWeight: 400 }
  body-sm: { fontSize: 0.8125rem, lineHeight: 1.25rem, fontWeight: 400 }
  label-md: { fontSize: 0.875rem, lineHeight: 1.25rem, fontWeight: 500 }
  label-sm: { fontSize: 0.75rem, lineHeight: 1rem, fontWeight: 500 }
  code:
    fontFamily: ui-monospace, Cascadia Code, Consolas, monospace
    fontSize: 0.8125rem
    lineHeight: 1.25rem
    fontWeight: 400
```

- **Headline** 用于欢迎语、登录页等具有独立视觉重心的标题。窄屏对话欢迎语用 `headline-md`，宽屏用 `headline-lg`。
- **Title** 用于工作区页标题、弹窗、表单分区和条目主信息。页面用 `title-lg`，分区用 `title-md`，Bot 名称等条目用 `title-sm`。
- **Body** 用于阅读、填写和解释。对话正文随宽度使用 `body-md` 或 `body-lg`，短说明、页标题描述和时区用 `body-sm`。需要仔细阅读的自然语言审批原文使用 `body-lg`，保留换行。
- **Label** 用于简短控件文字、字段标签和状态徽标。主要操作的强调由底色和位置表达。当前进度和错误的详细说明按正文排版。
- **数字与代码** 用等宽数字对齐时间和用量等数值，字号随信息的重要程度选择。命令、日志、代码差异和需要精确核对的标识使用等宽字族。

普通文字继承 LumenUI 的无衬线字族，登录界面沿用本地 Noto Sans SC 子集及平台回退。文字角色参考 Material 3，文件结构和 YAML 字段遵循 Google Labs DESIGN.md。[Material 3 Applying type](https://m3.material.io/styles/typography/applying-type) · [Google Labs DESIGN.md](https://github.com/google-labs-code/design.md/blob/main/docs/spec.md)

## Layout

### 侧栏

桌面展开宽度为 `17rem`，收起和窄屏时用 `3.5rem` 图标栏。展开时，创建 Bot 入口位于顶部，Bot 列表与会话记录用细线分组。分组标题小于条目文字，当前项用圆角底色标记。收起后保留 Bot 图标，历史会话仍可通过对话顶栏打开。窄屏沿用现有底部导航。

### 消息区

消息区和底部输入区共用居中内容列，最大宽度 `42rem`。消息条目之间留 `2rem`，视口宽度达到 `40rem` 时增至 `2.5rem`。正文从窄屏的 `14px / 24px` 调整到较宽视口的 `16px / 28px`。用户消息靠右用浅底气泡，助手回复靠左直接排版。空会话用居中提示和留白引导输入。长文本可换行，历史与流式回复沿用同样的排版。

## Shapes

```yaml
rounded:
  surface: 16px
  control: 14px
  composer: 20px
```

## Components

```yaml
components:
  page-title:
    typography: '{typography.title-lg}'
  dialog-title:
    typography: '{typography.title-lg}'
  button:
    typography: '{typography.label-md}'
    rounded: '{rounded.control}'
  brand-button:
    typography: '{typography.label-md}'
    backgroundColor: '{colors.primary}'
    textColor: '{colors.on-primary}'
  brand-button-dark:
    typography: '{typography.label-md}'
    backgroundColor: '{colors.dark.primary}'
    textColor: '{colors.dark.on-primary}'
  record-list:
    backgroundColor: '{colors.surface}'
    textColor: '{colors.on-surface}'
    rounded: '{rounded.surface}'
  record-list-dark:
    backgroundColor: '{colors.dark.surface}'
    textColor: '{colors.dark.on-surface}'
    rounded: '{rounded.surface}'
  status-badge:
    typography: '{typography.label-sm}'
  composer:
    rounded: '{rounded.composer}'
```

### 输入框

输入框位于消息滚动区下方，采用 `20px` 圆角、单像素边框和轻微阴影。工具按钮在左，输入区域居中，发送或运行操作在右。键盘聚焦文本框时，现有边框切换为对比度更高的中性色。发送按钮在可用与禁用状态间保持尺寸和位置。窄屏为底部安全区留出空间，长草稿和展开的工具内容沿用有界滚动。

侧栏层级、消息留白与输入框形态参考 [Perplexity 的第三方视觉分析](https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/perplexity/DESIGN.md)。

### Bot 与提醒页面共用规则

- **列表层级**。Bot 和提醒列表使用统一的页面标题样式。列表容器用 `--surface` 实色底，外框和行间用 `--separator` 细线。条目主信息用 `title-sm`，简介、时区等辅助信息用 `body-sm`。条目支持键盘聚焦和窄屏换行。两个列表都用同一空状态组件。
- **操作主次**。Bot 列表的「新建 Bot」和设置底部的「保存设置」或「创建 Bot」都用前景色实底。行级编辑、取消和提醒列表上方的关联入口使用低强调样式。
- **设置分组**。Bot 设置按基本资料、角色与模型、权限与技能分组。标题和说明分别使用常规前景色与辅助文字色，分组用细线分隔。字段读取错误保留在对应区域，保存错误和主操作放在表单滚动区下方。
- **提醒信息**。列表先显示提醒标识，再显示原样返回的触发时间与时区。状态徽标始终显示文字。面板较窄时，徽标排到时间信息下方。

### 设置子页

- 页标题用 `title-lg`，短说明用 `body-sm`。按钮、徽标和弹窗标题的排版由组件层提供默认值，各场景可以用局部工具类指定字号。
- 表单按用途分组，分区标题用 `title-md`。表单和列表共用 `along-settings-surface` 的实色底与细边框。字段说明和校验错误贴近对应输入，提交反馈留在操作区附近。
- 行名称用 `title-sm`，简介和版本等辅助信息用 `body-sm`。相邻行用细线分隔。主要提交操作使用实底，行内操作降低强调。模型行的设置、检测和移除收在同一个菜单里。
- 模型页在内容区足够宽时并排显示服务商列表和详情。窄屏默认显示当前服务商详情，从「切换服务商」打开完整列表。选中已添加的服务商或预览常用服务商后，返回详情并将键盘焦点移到详情标题。

### 连接应用与分步引导

- **应用目录网格**。`/connectors` 在宽屏采用双列圆角卡片网格（窄屏单列），复用 `--surface` 实色底与 `--separator` 细边框；顶部展示轻量分段标签与直达「行迹与边界」的总控入口，强调所有外部连接统一受本人边界约束。每张卡片包含左侧应用图标、名称（`title-sm`）、边界徽标（如「只读」「按范围学习」）、单行日常用途说明（`body-sm`），以及右侧鼠尾草浅绿方圆「+」添加入口或已连接管理入口。
- **契约式三步引导弹窗**。连接个人邮箱等需要明确边界的能力时，复用 LumenUI `Dialog`（实色 `--surface`、`rounded-2xl`、窄幅居中 `max-w-md`），顶部用三段步进条表达进度（`1 约定边界 → 2 验证连接 → 3 选定范围`），主操作使用 Along 品牌绿（`brand-button`：`#1f6f4a` / 深色 `#a4dfc5`）与 `14px` 控件圆角：
  1. **约定边界（会做 / 绝不做）**。顶部横向展示服务商图标、名称与「严格只读」标记，主体用「会做」与「绝不做」两栏明确交代读取用途、不改未读、不代发、不默认开启记忆学习等边界，底部点「同意边界并继续」。
  2. **验证连接与内联指引**。保留清晰字段标签与 `14px` 圆角边框输入框（主流邮箱默认仅填邮箱地址和授权码，密码框内嵌显隐切换，服务器参数收在可展开高级区），上方提供鼠尾草浅底（`--along-selection`）可展开「怎么获取授权码」三步指引与官方入口链接，底部点「验证并读取目录」。
  3. **圈定只读范围与收口**。验证成功后展示友好名称的文件夹勾选卡（如 `INBOX` 显示「收件箱」并默认预选）及回看天数、单次封数范围控件；保存后给出前往「常事」开启巡检与查看「行迹与边界」的下一步入口。
- **浏览器侧栏配对与工作区**。浏览器侧栏归入「连接应用」（`/connectors` 目录卡与 `/connectors?app=extension` 管理页），不再占用独立「设备」页。点击卡片 `+` 或「连接浏览器侧栏」打开同一套三步契约弹窗（`1 约定边界 → 2 复制配对码 → 3 侧栏粘贴`）：无需手动为浏览器命名（自动识别 Chrome / Edge 侧栏），明文配对码仅展示一次并在关闭弹窗或触发 `pagehide` 时立即清空，管理页只保留简洁已配对列表与一键吊销。扩展侧栏自身采用极简 Agent 侧栏结构：44px 单行顶栏内联 Bot 切换与轻量图标动作，未配对时仅保留单一配对码输入框（连接地址收在折叠区），已配对后主区为无边框编辑排版回复，底部为统一悬浮圆角输入卡片，内嵌紧凑网页附件胶囊、行内「当前页 / 选中内容」工具胶囊与品牌绿圆形发送/停止按钮。
- **文案与凭据安全底线**。面向用户的标题、说明和错误提示使用自然日常用语，不以底层协议词代替解释；切换服务商、关闭弹窗或触发 `pagehide` 时立即清空内存与输入框中的密码并中止未完成探测。

## Motion & Micro-interaction

- **Motion** 为 Along 管理的设置子页、窄屏服务商列表与详情、工作区面板做淡入淡出和短距离位移；多步引导弹窗（如连接个人邮箱）按前进/返回方向执行短距离水平滑动与顶部进度条填充，内联指引区支持平滑展开。新内容随状态提交立即可用，不等待旧内容退场；退场层退出点击和键盘焦点顺序。滚动、导航和焦点仍由各界面负责。
- **CSS** 继续处理悬停、焦点、选中色、输入边框、加载旋转和骨架，以及主题揭幕和 Bot 侧栏宽度过渡。**LumenUI** 保留弹窗外壳、菜单、选择器和折叠区的生命周期与过渡，不由 Motion 接管。
- 系统开启「减少动态效果」时，上述内容立即切换，无淡入淡出或位移等待。焦点定位、状态提示和错误反馈仍保留。
