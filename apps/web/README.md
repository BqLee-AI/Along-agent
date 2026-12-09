# @along/web

Next.js App Router Web，采用自有 LumenUI 与 Tailwind CSS v4。工作区以对话为主，桌面可展开今日安排和提醒。左栏提供 Bot 和当前 Bot 的历史会话。账户和模型服务通过设置面板访问。登录、建号、原身份转正与退出沿用正式账户合同。

## 组件库与主题

对话页的布局、视觉层级和主题变量用法见 [Along 对话页视觉规范](DESIGN.md)。

基础组件直接从 `@lorelum/lumen-ui/components/*` 导入。根布局保留服务端组装，`LumenProvider` 统一配置 Linen 材质，下拉菜单、选择器和弹窗继承同一主题。圆角和明暗底色由 `globals.css` 的共享令牌管理。下拉菜单和选择列表用实色底盖住后方内容，其他浮层按用途使用磨砂材质。

应用主题以中性色为底。对话左栏用细分隔线区分 Bot 与会话记录，以浅色底标出选中项；移动端保留底栏。聊天输入框左侧是工具按钮，右侧是深浅随主题变化的实色发送按钮。组件交互使用 LumenUI 公开的控件和材质。

包使用固定上游 commit 生成的官方 scoped 分发包，以 `file:vendor/...` 与单一 `bun.lock` 安装，不要求部署机访问私有 GitHub 或依赖 npm 发布。`vendor` 中的 tgz 是有意保留的版本化依赖，不是临时构建日志；Docker 在冻结安装前复制它，本地生命周期将它纳入构建输入摘要。升级时从获准源码版本运行上游官方构建/打包入口，替换归档并更新锁文件，不直接修改归档内的产物。自有代码沿用上游 UNLICENSED 标记，第三方许可包含在分发包中；不对外发布。

容器构建使用独立的 BuildKit Bun 下载缓存，避免冻结依赖变化时重复下载整套依赖；缓存只属于 builder，可随时清理，清理后仍按同一锁文件安装，不改变版本或跳过冻结校验。

固定分发：`@lorelum/lumen-ui@0.0.1-alpha.0`，来源 `lorelum/lumen-ui` commit `b95a5409bfaba0e0f8db65c7a82257425f2ca99e`；归档 `vendor/lorelum-lumen-ui-0.0.1-alpha.0-b95a5409bfaba0e0f8db65c7a82257425f2ca99e.tgz`，1,571,722 字节，SHA-256 `41c9e11666c165e9ca110d807eefdd82ab42d692d7706135b7b9dd3df2acc573`。使用原前端已有的官方分发产物，不修改归档。

迁移组件时须显式保留表单提交类型、GET 筛选字段、原冻结批准内容与未选资料状态。链接按钮使用 render、`nativeButton={false}` 与 `role="link"`，保留锚点导航而非被默认识别为按钮。菜单使用库的 render 组合，离开确认保留 alertdialog 语义、取消优先焦点及触发器返回；选择工具、登记、分页和恢复只读，不得顺带发送或继续运行。

`/conversations` 由工作区 shell 中持续挂载的对话面板承载；切换工作区时保留对话状态。读取态仅表示读取，不提供假的发送、停止或恢复操作。

桌面聊天可用左上角的侧栏按钮收起 Bot 名称和会话列表，仍可从窄栏切换 Bot；开合时侧栏宽度平滑过渡，不切换当前会话。启用减少动态效果后立即开合。移动端沿用窄栏和会话入口。

工作区和弹窗进出场使用短位移与淡入淡出；侧栏开关在鼠标移入、移出时过渡底色，按下时轻微收缩。所有这些动效遵循系统的减少动态效果偏好。

用户消息以右侧浅色气泡呈现，模型回复在左侧直接排版，不加气泡底色；流式回复与历史回复样式一致。普通对话不在回复下显示「运行详情」或空的批准列表；需要核对作用范围、处理异常或恢复运行时，仍可查看相应详情与操作。有实际批准或执行回执时仍可审阅。需要补充的问题在回复旁展示。若原任务需要选择目标或指定保存位置，可在发送前点「补充上一个问题」；未选时不附加原运行引用。

回复的复制按钮旁可悬停或用键盘聚焦查看本轮任务结果、累计 Token 和所用模型。费用取决于服务商提供的计费数据。需要用户操作的批准和继续入口仍在对话中。附件添加失败的提示显示 5 秒后淡出。输入框下方的常驻文案为「内容由 AI 生成，仅供参考」。

将本地文件拖进聊天区，或用输入框左侧的「＋ → 添加本地文件」。选定后可按文件名检查或移除，再输入要处理的事情并发送。支持 UTF-8 文本、Markdown、CSV、JSON 等文本格式，最多 5 个，指令与文件合计受单条消息 20,000 字符的限制（含序列化开销）。服务器接纳消息后才清空原草稿；若明确拒绝，原指令和附件一起保留。成功发送的文件内容随会话保存，交给所选模型。消息气泡中的文件名可展开查看正文。
只有实际选中的文件会显示在附件列表里。直接粘贴到输入框的内容会作为文字显示。

在「设置 → 技能」可新建文本技能，或选择 UTF-8 `SKILL.md` 文件，预览名称、用途、正文和附加信息后保存。Bot 设置中的「技能」负责分配；在聊天输入区可为一条消息显式选用一个版本。服务端拒绝时保留原稿和选择，可刷新技能、更换版本或明确不使用技能；接纳后清除该选择。历史保留实际使用的名称与版本。技能不会授予工具或资料权限。

技能页提供周报整理、会议纪要、文档审阅、待办提取和网页资料整理。点预置技能右侧的「＋」可将副本保存到「我的技能」，再到 Bot 设置分配。读取网页须启用浏览器 runner，在 Bot 的「工具与资料范围」勾选「读取公开网页」，并在当前消息中提供完整的公开 HTTPS 链接。
「我的技能」标题旁的刷新图标会重新读取技能列表。

## 桌面工作台与动效

1024px 起以聊天为主，右侧工具栏顶部的铃铛打开复查通知，有通知时显示近期条数。概览、提醒、记忆和助理在同一工具栏，打开的侧板宽度最多 440px，独立滚动。再次选择当前入口或点击关闭可收起侧板。窄屏从底部导航打开通知或切换工作区。隐藏聊天不卸载会话、草稿和订阅。

对话首页在中间显示欢迎提示。欢迎页与对话共用左栏，可直接选择 Bot，也可在左栏内展开创建表单。Bot 图标同时显示在左栏和对话标题，改名或排序不会改变图标。窄屏保留常驻图标栏，创建表单紧贴图标栏展开。表单预填通用助理配置，继承账户默认模型。工具和资料默认未授权，可以在高级设置中按需选择。新对话只有发送消息后才会开始运行。

桌面可在侧栏分隔线中部收起或展开 Bot 和会话记录。切换侧栏时保留当前对话。

对话标题旁的「编辑 Bot」管理当前 Bot。高级权限按提醒、偏好与概览、工作区文件、外部文档、记忆与运行记录、已登记资料分组。各组可独立展开，并显示已授权项数。应用导航中的齿轮打开全局设置。

创建或编辑 Bot 时可以选择 8 MB 以内的 JPG、PNG 或 WebP。应用居中裁成方形头像，保存后显示在左栏和对话标题。移除头像后恢复默认图标。

「设置 → 账户 → 个人资料」可上传或移除本人头像。对话里 Bot 头像在回复左侧，本人头像在消息右侧；未设置图片时显示默认图标。

工作区有概览、提醒、记忆和助理四个入口。「助理」列出本人 Bot，点一行可进入对应 Bot，打开列表或选择 Bot 不会自动发送消息。设置收纳账户、模型、资料与扩展连接；资料页提供目录登记入口及按需展开的纪要与任务表工具。已登记目录可从聊天加号菜单选用。待办、日记、渠道和设备显示各自的能力边界。

「设置 → 账户 → 工作区登记」显示本人已登记目录的名称和读写范围，并提供宿主机登记命令。资料页的「查看登记」直接跳到该区域。

「设置 → 账户」首页集中显示个人资料、账户安全和工作区入口。打开「个人资料」可修改显示名称和默认时区，时区留空后保存可清除。联系邮箱、密码和会话管理各有独立页面，管理员入口汇总邀请和账户管理。

设置页用实色面板和细分隔线组织表单与条目。页标题、分区标题、条目名称和辅助信息沿用统一字级。主要提交或连接操作用实底按钮，返回、刷新和条目操作降低强调。模型页将清除密钥和删除接入放在模型列表下方的折叠区。技能页先显示个人技能，再列预置技能。连接和能力状态用文字显示。

「设置 → 连接应用」在同一列表中显示飞书和腾讯文档。飞书行显示机器人连接状态，并提供扫码和断开操作。腾讯文档行的「连接」进入空间设置。
「设置 → 聊天工具」的微信卡片显示官方图标与连接状态。已连接时，卡片内的图标可发送测试消息或打开解绑确认。

概览优先显示待确认事项和提醒，已记录触发数不代表送达。提醒支持按状态筛选及查看详情。记忆页可手动添加项目、偏好或目标，保存后在列表中显示。条目内可更正或停止使用，来源与版本按需展开。停止使用不会删除原会话。

从「概览 → 每日简报」查看历史、勾选关注主题、搜索或快捷选择城市。微信推送区显示绑定状态，并提供绑定入口。每日订阅开关随「保存订阅」生效。

首页默认显示聊天，`/?surface=workspace` 打开概览，`surface=chat` 保留工作区路径但只显示聊天。`conversation_id/run_id` 随工作区链接保留，刷新和返回可以恢复表面与会话。切换、筛选和收起不重建会话控制器、不重复 SSE 或发送。显式新对话与不同历史身份仍遵守在途离开保护。运行检查是同一控制器的只读投影，只定位原批准与结果，不复制操作。

桌面工作区使用中性色底和分隔线，工具条用图标、文字和选中标记区分入口。玻璃材质保留在内容卡片与浮层；对话侧栏和输入框采用实色底。

聊天顶栏不使用通栏底色或分割线；会话操作集中在右上角的浮动胶囊内，顶部仍留出独立空间，不遮挡消息。

设置子页、窄屏模型服务商切换和工作区面板使用 Motion 处理内容进出；弹窗外壳及其浮层沿用 LumenUI 生命周期和 CSS 过渡。主题切换的圆形揭幕、按钮反馈及侧栏过渡仍独立处理。系统开启「减少动态效果」时直接切换内容、即时换色，保留文字与状态反馈。[动效职责](DESIGN.md#motion--micro-interaction)

Bot 侧栏开合时一次更新聊天区宽度，侧栏通过位移和淡入淡出过渡。微信扫码弹窗通过缩放和淡入淡出过渡，获取二维码时预留展示区域。

## 功能所有权

- `app/` 只负责路由、RSC 与身份入口；`shell/model`、`shell/viewmodel`、`shell/view` 管理工作区 URL、表面和持续框架。
- `features/{conversations,brief,reminders,approvals,account,capabilities,model-settings}` 按功能归属。`model/` 管类型、数据访问、转换和纯投影；`viewmodel/` 管状态、命令与异步生命周期；`view/` 管展示和 DOM adapter。
- `features/conversations/viewmodel/use-conversation-task.ts` 是会话生命周期唯一 owner；批准、提醒和账户各有独立状态所有者，不复制领域授权。
- 持续挂载的对话面板共享一份历史会话列表，侧栏和历史弹窗使用相同的分页与读取状态；会话运行、事件和命令互斥仍归同一个对话生命周期 owner。
- 资料登记读取与只读事件跟随分别由独立 Hook 管理请求和清理；事件仍交由对话 owner 校验并接纳，资料必须显式选择。会话内批准结果归批准域，确认与继续仍由对话 owner 协调。
- 对话与模型设置共享已保存的模型目录；未保存的地址、Key 和检测状态只属于设置页，刷新目录不应清除设置草稿。已关闭设置页的迟到写入完成时重新读取服务端目录，避免旧响应覆盖新设置。批准的冻结核验与提交归批准域，内联批准后仅在原等待点仍有效时经对话协调者继续。
- `shared/http` 是基础传输与游标读取；`shared/session` 是跨功能身份/认证跳转传输；`shared/ui` 是无业务基础 UI、主题与局部 Motion 策略。被替代的业务根文件与兼容 re-export 不保留。
- 依赖门禁保护 model 不反向依赖展示、功能不导入路由、shared 不导入业务；view 禁止直接 fetch。门禁必须解析真实 `@/` 调用，不靠文件名或源文本断言冒充架构验证。

## Run

正式安装请先按 [本机使用指南](../../docs/guides/local-lifecycle.md) 使用原安装的初始化/启动/停止/升级入口。以下分进程命令仅用于开发，不等于受支持安装或真实模型/文件闭环验收。原安装缺私有配置时应定位原配置并由部署者处理，不生成替代秘密、owner、资料根目录或临时安装绕过。

```bash
# API (repo root; DATABASE_URL + TZDB_VERSION required)
bun run build:packages
bun run --filter @along/api dev

# Web on http://localhost:3100
bun run --filter @along/web dev
```

开发服务器允许 `localhost` 和 `127.0.0.1` 访问 Next 的开发资源；其他主机名需显式配置可信开发来源。不要给 Web 的开发命令加 `--bun`：该选项设置的 `NODE_OPTIONS=--bun` 会使使用真正 Node.js 的 PostCSS 子进程启动失败。

`API_BASE` defaults to `http://127.0.0.1:3000`. Server components forward the
incoming session cookie; the browser talks only to the same-origin proxy at
`/api/v1/*` (SSE is streamed through it).

### 设置动效浏览器回归

在本地预览上运行（需要 Chrome 和 Node.js；Node.js 只负责启动浏览器）：

```bash
WEB_PREVIEW_URL=http://127.0.0.1:3100 bun run --filter @along/web test:browser
```

测试使用独立浏览器会话和真实页面，不复用个人 Chrome 登录、不写业务数据，
也不纳入无需启动预览的单元测试。它在旧页尚未退场时用键盘走完「资料 → 设备 → 资料」，
检查旧内容不冒充当前页、不拦截交互，且焦点停在最后打开的页标题。
对话外壳的 Bot 和模型目录 GET 使用空列表夹具；设置页面和路由仍由预览服务提供。

Controlled local development can explicitly enable the API dev bridge:

```bash
ALLOW_DEV_AUTH=1 DEV_OWNER_ID=<seeded-user-uuid> ...
```

## D2

`src/features/reminders/model/presentation.ts` renders frozen
server strings (`fire_at_local`, `echo_text`) and never reads
`snapshot.fire_at_utc`; `test/presentation.test.ts` mutates the UTC instant and
asserts the output is unchanged. Oxlint rejects `new Date(...)`/`Date.now()`
under `apps/web`.

## 模型设置与对话选模

设置面板中的模型服务通过同源 API 管理多个个人接入。可直接填写地址和 Key；保存后 Key 不回显，留空沿用，输入新值替换。修改地址时不能沿用已保存 Key，须替换或明确清除；清除会撤销相关旧版本的后续凭据使用。密钥旁的服务商连接检测使用未保存草稿，检查接口是否响应，不保证任何模型可用，也不代表已验证密钥。模型列表中可直接检测各个模型，并在通知中查看文本流、工具往返和 usage 的实测状态；检测通知在 10 秒后自动关闭。两种检测均支持无需密钥的端点。模型同步只使用已保存配置，合并发现结果，不删除手动模型。列表发现不保证模型调用权限。

手动添加模型或从模型列表打开高级设置时，可配置该模型的上下文窗口和最大输出 token 数。上下文窗口留空使用系统默认值，最大输出留空不指定上限；修改只对新的运行生效。Along 支持文本输入和输出；图片输入可标记为未声明、支持或不支持，但只记录声明，不检测图片能力，也不开放上传图片。面板内沿用普通模型检测。

模型设置提供智谱 BigModel、Z.AI、DeepSeek、Kimi、阿里云百炼、SiliconFlow、OpenAI 和 OpenRouter 的常用接入预设。点击服务商名称只查看信息，点击加号或详情中的添加按钮才创建接入并在草稿中填入标准 API 地址，仍需用户保存并按服务商要求提供密钥；地址可修改，自定义接入仍可使用。品牌图标来自 Lobe Icons，许可随图标保存。百炼预设使用北京地域的通用地址，其他地域或业务空间专属域名需自行调整；GLM Coding Plan 有单独的端点及使用范围，不等同于普通 API。

每个服务商分别保存默认模型；在该服务商的模型列表上方选择本接入的模型，或选择“未设置默认模型”取消。接入需启用并保存地址，无密钥端点可用。设置某个服务商默认时，该模型同时成为对话的全局默认；清除其他服务商的默认不改变当前全局默认。对话也可显式选择启用接入中的完整模型 ID，只影响下一次新 Run。使用默认时请求省略选模字段，由服务端在接纳时决定。重试保留原请求意图；历史展示服务端冻结的接入名称和模型，不从当前设置推测旧运行。模型设置及冻结投影依赖服务端实现对应 API；不可用或读取失败时页面显示错误。

## Conversation Runs

- 对话默认进入真实 Agent，无需先选提醒或资料，也不要求工作区登记；输入区在发送和运行结束后保留，同一会话可以连续追问。普通对话使用既有 `harness`，创建提醒快捷入口仍使用 `business`，处理资料使用带显式工作区的 `harness`；不自动 fallback。资料任务必须显式选择服务端读取成功的真实登记；展示完整可读/可写相对范围和受管副本边界，不默认选首项、不接受任意宿主 root。无写范围可只读；空登记与读取失败分别提示，`HARNESS_UNAVAILABLE` 不自动断言为缺模型。
- 聊天使用居中消息区与视口底部输入；左侧「＋」展开提醒、资料和普通对话，已选工具可移除。模型选择控件悬停时显示背景，发送按钮在可用状态变化时保持位置和尺寸。资料选择和完整范围在输入框内按需展开，未明确选登记不能发送资料任务。低高度窗口中的工具范围和长输入共享有界空间，超出部分内部滚动，保留输入框操作而不撑高页面。Enter发送、Shift+Enter换行，输入法确认不误发。消息只在接近底部时自动跟随，手动向上阅读可通过“回到最新”返回。
- 模型回复时，输入框右侧只显示一个控制按钮：支持安全点暂停时为「暂停此运行」，否则为「停止回复」。暂停后可在运行面板明确继续或停止同一运行；停止会请求取消，不等于暂停。
  暂停请求尚无回执或失败时，输入框下方保留「停止此运行」。若运行由其他页面发起、当前页面不能跟随回复，则在输入框下方提供「读取最新状态」，不展开技术详情。
- Bot 的公开网页搜索默认关闭。逐条搜索和仅限本轮原文的旧授权需要重新勾选并保存。开启后在普通聊天里直接提问或追问，Bot 可结合用户先前谈到的公开主题和时间提炼 1–128 字符的检索词，发送给部署的搜索服务；不会附带整段聊天或文件。不要把敏感信息作为公开搜索主题。附件、技能、澄清、提醒、资料和新闻简报等不参与按需搜索。搜索和其他业务工具在同一轮互斥；搜索服务未配置仍可聊天。读取本条消息中的完整公开 HTTPS 链接仍需独立授权。
- 通用浏览器任务和公开网页搜索分别授权。在支持的部署中，先在「编辑 Bot → 高级权限 → 浏览器任务」授权，再从原聊天的「＋ → 开启浏览器任务」输入起始公开 HTTPS 地址和本次目标，不附带文件、技能或简报。只为本次运行扩展站点或资源权限；外部提交仍需核对实际请求单独批准。
- 从原聊天的浏览器任务面板刷新状态、停止运行或接手独立浏览器。只在面板显示可信站点与画面时输入登录或验证信息，完成后显式「交回 Along」；不要将凭据写入聊天。关闭聊天不取消任务，重开可回到仍存活的原浏览器。已交付文件可从原助手回复下载；不会为读取历史而重开浏览器。
- 空会话以居中的提示和留白呈现。消息与输入框共用居中的窄内容列，键盘聚焦时输入框的细边框切换为对比度更高的中性色。
- 助手实时增量与最终档案共用安全 Markdown 渲染，支持标题、列表、代码块、链接与表格；不执行原始 HTML，不以逐字动画伪装模型流。运行细节默认折叠，等待批准、明确继续和未知效果的必要提示仍直接可达；助手文本不作为工具效果回执。
- Agent 默认简体中文，用户明确要求其他语言时遵从；代码、标识符与专有名称保持原样。这是原生上下文中的语言指令，不是前端翻译或替代回复。
- 新 Harness 运行接纳时冻结同一用户、同一会话最新 63 条可见 user/assistant 消息与本轮完整输入，总计最多 64 条；这是有界上下文，不是永久记忆。旧工具调用不会作为待执行动作重放；批准恢复使用原冻结引用，不混入后来消息。超过 1MiB 协议帧限制时明确失败，不截断当前输入或切换模型。
- 今日的 `intent=reminder|document` 链接只预选新消息表单，选择/填写不执行；已有会话/Run 身份 query 优先，不改变冻结范围或继续旧 Run。执行中、批准挂起或效果未知时保留输入面并说明不可发送原因，不能靠新消息绕过原运行。
- `thread.started` supplies the conversation and Run IDs. The address becomes
  `/conversations?conversation_id=…&run_id=…`; reopening it reads buffered
  conversation events and the owner-scoped Run view, without starting execution.
  Event sequence IDs deduplicate replay and same-Run continuation.
- Fresh plain Agent sends explicitly include `authorization_revision:'delegation/1'`.
  Reminder and document shortcuts omit it and retain legacy authority. Explicit
  same-key retries reuse their original frozen body, including pre-upgrade
  requests without this field; historical reads never add or upgrade authority.
- New non-workspace Agent runs consume SSE `v2` and the matching `RunView`:
  frozen `authorization_revision` and `execution_lifecycle` are not inferred from
  the page version. `request-bound` is shown as connection-bound on admission
  and historical reads, with no background continuation promise. Refresh,
  reconnect and login remain GET-only; accepted timezone settings are not
  rolled back or automatically repeated after disconnect.
- When a Run actually reports `server-owned`, the page displays that lifecycle
  rather than the connection-bound warning. Running Runs are followed through
  `GET /conversations/{cid}/runs/{rid}/events?after_seq=…` after history is
  read. The stream carries existing SSE events; persisted sequence cursors
  deduplicate reconnects. Three bounded GET attempts are made before offering
  a manual read; 401/403/404 stop retries. Leaving only detaches the view.
  Admission and execution authority remain server-side decisions; the page
  displays the lifecycle frozen for that Run rather than inferring it.
- `GoalResult` is the durable source for goal status, item outcomes, accepted
  receipt references, clarification and final answer. Run `done` means execution
  ended, not that the goal completed; partial, blocked, cancelled and unknown
  results retain their own status and already accepted effects. The saved final
  answer replaces a live draft when available and remains inspectable beside
  the structured result. Historical SSE `v1`, reminders, workspace grants and
  inline approval/explicit continuation workflows keep their existing behavior.
- Plain Agent sends do not promote a cached `/me` preference into an explicit
  timezone hint. Admission reads the actual saved preference; legacy shortcuts
  and explicit ambiguity choices retain their original timezone input.
- Approval links retain those original IDs and open a separate tab. An approval
  may arrive before its native snapshot commits. Request-bound execution retains
  its disconnect cancellation contract; server-owned execution only detaches
  the subscription.
  confirm/reject/revise 后返回原标签页或原 Run 深链，先读取状态，再在“此运行的操作”中明确继续。文档批准页只授权，不写文件、不自动 resume；批准早于挂起或 `can_resume=false` 时保留授权事实，不能一概解释为尚未批准。普通挂起 EOF 不是成功或取消。
- Resume requests retain the checkpoint and idempotency key in session storage.
  After an uncertain result, read the original Run first. If the fresh state
  still permits continuing the same checkpoint, the user may explicitly retry
  with the same key; refresh and reconnect never resend it automatically.
  **读取运行状态** is read-only.
- **停止原运行** first posts the durable cancel action with a retained
  idempotency key, then aborts the stream. It does not undo accepted effects.
  The proxy forwards actual Next request cancellation and downstream reader
  cancellation to upstream fetch and its reader.
- Session reads use the canonical `Me` and envelope contracts. An explicitly
  enabled dev bridge may return `csrf_token:null`; this remains a valid actor and
  omits only that header. Signed sessions retain their CSRF token and server-side
  validation. Successful envelopes use `error:null`.

`test/conversation-run.test.ts` covers schema-validated fragmented suspension
events, replay sequence deduplication, request-abort and downstream-reader
cancellation. Browser acceptance must also
exercise the real approval/continue/stop/reload surface against the native/API
stack; unit coverage alone is not provider or complete R1 evidence.

## Pages and read-only recovery

- `/` 是今日工作区，展示真实简报日期、时区、读取范围与过期/错误，不把摘要称作全量。`/conversations` 选择持续聊天及按建立时间排列的历史发现。原会话读取已存消息并可明确发送下一轮；`conversation_id/run_id` 深链保留原话、回复、批准与效果，消息档案不猜 Run 对应，也不重复拼接最终档案与流式回复。
- `/approvals` 是提醒确认；文档批准从原 Run 的修改与结果打开 `/document-approvals/{id}`，没有虚构的文档批准集合。校样页保留完整 before/after、目标全文、版本与冻结正文；确认直接以原 `preview.body` 为 `seen_content`，不 trim、不从 DOM/diff/摘要生成。
- `/tasks` 和详情只承载提醒；`/activity` 分别分页读取任务范围索引与选中任务事件。会话/消息/事件/批准/提醒各自沿原游标 GET，失败保留先前获取的内容与游标，不声称已加载范围为全量。
- 打开历史、展开操作、分页、刷新、返回及重登恢复不自动发业务 POST。副作用丢响应先读原事实；继续/取消的显式同键恢复沿原合同，不自动换键或新 Run。
- 授权、Run 与效果独立读取：approved/not_started 不称保存，applied 不称全文核对，verified 才表示有新读取核对；unknown 可能已写入，不能盲重做。取消不撤回既成效果，助手回复不是保存回执。
- page/layout 保留 Server Component 组装；交互 View 使用基础组件，功能 controller 分别拥有对话生命周期、批准决议和账户操作；HTTP、解析与纯投影复用 `shared`、各功能 model 与公开 contracts，不建立第二执行事实源。分层真源见 [design/01 §6](../../docs/design/01-tech-stack-and-repo-structure.md#6-r1-web个人助理与职责边界)。
- 键盘、窄屏与长正文是交付要求；源码描述、测试文件存在或受控 HTTP 浏览器观察均不能替代正式安装、真实 provider、唯一 apply 与新全文 read 的端到端证据。

## Scope

- v0 reads `GET /brief`, approvals, tasks, task events, and the
  conversation SSE endpoint. No client-side time conversion, no local task
  writes, no LLM brief.
- Account access uses the reviewed narrow `/auth/status`, `/auth/initialize`,
  `/auth/claim`, `/auth/sign-in`, `/auth/sign-out` endpoints and `GET /me`.

## Accounts and recovery

- Open **账户** (`/account`) to read installation and workspace state. Only a
  verified `setup_required` status enables the `/setup` administrator form;
  unavailable/invalid status never implies an empty installation.
- `/claim` explicitly confirms only the current eligible signed legacy actor.
  A development bridge cannot claim. Without an eligible old session, the
  deployer must use the original installation's `local:account` command to
  explicitly select and confirm the original account. Existing passwords are
  not overwritten by claim/admission and other owners are not merged. A
  forgotten password of an admitted account is reset only through
  `local:account --reset-password` on the trusted local terminal.
- `/login` accepts an admitted account's username or verified contact email.
  Passwords retain leading and trailing spaces, support paste/password managers,
  and are never put in a URL or browser storage. Sessions expire after seven
  fixed days; reads do not extend them.
  All account forms declare native `method="post"` so a submit before hydration
  or with JavaScript disabled cannot put passwords into query parameters. Native
  page POST is not an alternate authentication endpoint and does not imply success.
  Invite, reset and contact-verification links capture fragment tokens only in
  memory and immediately clear them on entry and subsequent token hash changes.
  A new token resets the prior form result; opening a link performs GET reads
  only, and consumption always requires explicit submission.
- 登录页使用居中的 LumenUI 卡片。用户名和已验证邮箱可在同一表单内切换，密码找回入口位于密码字段下方，账户状态和返回位置收在「登录帮助」。新密码提示至少 8 位，最大 128 位是兼容上限。服务端通过 Better Auth 使用随机盐和 scrypt 哈希。
- 登录页自托管 Noto Sans SC 可变字体，字体子集覆盖账户界面文案和 ASCII。其他字符沿用系统字体，许可证与字体文件同目录。
- 账户设置不显示登录会话列表；保留批量撤销登录会话的操作。
- `/logout` requires an explicit submission and reports success only after the
  API confirms revocation. A failed/unknown response is not a completed logout;
  keep the page and inspect the actual state rather than assuming closing a tab
  revokes the session.
- Protected server reads, client actions and initial SSE HTTP 401 responses go
  to login with a safe in-site original path/query. Login's own 401 stays a form
  error; 403, 503 and established stream failures keep their actual meaning.
  Re-login restores only GET reads. It never saves or automatically replays a
  message, confirmation, cancellation or resume; existing same-tab explicit
  action retry keys are removed at the expired-session boundary.
- Account setup/claim success explicitly reports `pending_local_configuration`.
  This is not workspace/model readiness. `/account` distinguishes unconfigured,
  loaded, invalid and unreadable registration. The deployer completes/checks
  registration and reload through `local:account`, preserving the original
  owner, directories and secrets; file/reload failure does not undo the account.
- The proxy forwards the real request Origin without constructing one, preserves
  multiple Set-Cookie/no-store, and retains the existing streaming/abort path.
  `test/account-navigation.test.ts` covers navigation boundaries and actual
  protected/SSE response consumers; proxy regressions extend the existing real
  HTTP proxy tests. Real browser keyboard/paste/error/re-login and zero business
  POST replay still require integration acceptance.
