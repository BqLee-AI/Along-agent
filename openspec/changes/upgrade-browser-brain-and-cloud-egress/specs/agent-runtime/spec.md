## ADDED Requirements

### Requirement: 浏览器多模态视觉复用、历史观察投影与固定可信释放

TypeScript Harness SHALL 将浏览器脱敏截图直接接入既有 `#424` 多模态视觉通道，遵守冻结 `image_input` 能力协商、1 MiB 逻辑帧/`snapshot v4` 上限及 4 MiB 多模态 HTTP body 例外（发送前计量与实际出站请求体严格一致 `init?.body === body`），仅在当轮按图片 part 送模，历史轮次自动退化为占位文本，PostgreSQL 与 `snapshot v4` 零 base64 落库。Harness SHALL 为浏览器 Run 提供专用的历史观察投影（压缩过期元素列表与旧观察，保留已接受 invocation 身份与 `snapshot v4` 整批函数组投影校验兼容）、独立浏览器步数预算及重复卡死检测。浏览器批准等待点经本人「批准并继续」恢复后，可信 Runtime SHALL 直接执行绑定原批准的固定 `release` 动作，不再依赖模型生成 release 调用。新增浏览器动作定义与提示词 SHALL 仅在浏览器 Run 加载，普通对话 `DELEGATION_TOOL_IDS` 与固定系统提示词开销零增长。

#### Scenario: 浏览器脱敏截图复用多模态通道且零 base64 落库

- **WHEN** 绑定 `image_input === true` 的模型收到浏览器脱敏带编号截图并进入后续轮次，或绑定 `image_input !== true` 的模型执行浏览器观察
- **THEN** 视觉模型当轮通过合规多模态图片 part 接收截图（单次 HTTP body ≤ 4 MiB 且与计量一致），后续轮次自动退化为占位文本，PostgreSQL 与 `snapshot v4` 不存任何图片 base64；非视觉模型仅接收结构化文本观察，绝不发送 base64 文本

#### Scenario: 浏览器长任务历史观察投影与预算控制

- **WHEN** 浏览器 Run 连续执行多步观察与动作，上下文接近容量限制或连续出现无进展循环
- **THEN** Runtime 按确定性浏览器观察投影压缩历史旧观察（保留最新有效观察与全部已接受 invocation 身份，通过 `snapshot v4` 校验），在浏览器专用步数预算内推进任务；触发循环阈值时停止机械重试并请求接管或如实收口

#### Scenario: 浏览器批准恢复直接执行固定可信 release

- **WHEN** 浏览器批准等待点收到本人有效批准并启动唯一新 attempt
- **THEN** 可信 Runtime 核对原等待点与批准绑定后直接发起固定 `release` 调用，不消耗额外模型轮次决定是否释放；若发生取消、撤权或原批准已消费则拒绝派发

#### Scenario: 普通对话固定预算零回归

- **WHEN** 普通聊天 Run（未进入浏览器链路）组装工具目录与系统提示词并执行审批恢复
- **THEN** `DELEGATION_TOOL_IDS` 与普通对话固定系统提示词不含新增浏览器动作或长段引导文本，普通对话审批恢复 token 开销与自动压缩余量保持零回归
