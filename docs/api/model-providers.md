# 模型接入 API

个人模型接入、选择与检测由 [model-provider controller](../../apps/api/src/features/model-providers/http/controller.ts) 提供，设计见 [模型配置](../design/22-model-provider-settings.md)。Base Path `/api/v1`；统一 envelope、no-store。GET 需有效 actor；POST 在读取 strict JSON 前验身份、适用 CSRF 和安全连接（TLS、可信本地连接或受控代理），不接受 owner 字段。扩展令牌无该领域权限。

`Provider = {id,name,enabled,base_url,has_api_key,key_hint,models,model_context_windows,model_parameters,default_model_id}`。ID 为 UUID，模型 ID 区分大小写。`has_api_key` 只表示已保存凭据，不证明有效。`models` 保持字符串数组；`model_context_windows` 与 `model_parameters` 按模型 ID 索引。`Selection = {provider_id,model_id}`。

| 方法/路径                                                           | 请求                                                                | 成功 data                                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------- |
| GET `/model-providers`                                              | —                                                                   | `{items:Provider[],default_selection:Selection \| null}`    |
| POST `/model-providers`                                             | `{name}`                                                            | 未配置的 `Provider`                                         |
| POST `/model-providers/{provider_id}/actions/update`                | `{name?,enabled?,base_url?,credential?}`                            | 更新后的 `Provider`                                         |
| POST `/model-providers/{provider_id}/actions/delete`                | `{}`                                                                | `{deleted:true}`                                            |
| POST `/model-providers/{provider_id}/models/actions/sync`           | `{}`                                                                | `{provider:Provider,added_model_ids:string[]}`              |
| POST `/model-providers/{provider_id}/models`                        | `{model_id,context_window_tokens?,max_output_tokens?,image_input?}` | 更新后的 `Provider`；重复不覆盖已有设置                     |
| POST `/model-providers/{provider_id}/models/actions/context-window` | `{model_id,context_window_tokens,max_output_tokens?,image_input?}`  | 更新已有模型的高级设置                                      |
| POST `/model-providers/{provider_id}/models/actions/remove`         | `{model_id}`                                                        | 更新后的 `Provider`；使用 body 以保留 `/` 等字符            |
| POST `/model-providers/{provider_id}/actions/default-model`         | `{model_id:string \| null}`                                         | 更新后的 `Provider`；设置时同时更新对话全局默认             |
| POST `/model-providers/{provider_id}/actions/test-connection`       | `{base_url?,credential?}`                                           | `{status:'passed',latency_ms:number}`                       |
| POST `/model-providers/{provider_id}/actions/test`                  | `{model_id,base_url?,credential?}`                                  | `{text_stream,tool_round_trip,usage}`，各项为 `ProbeStatus` |
| POST `/model-selection/actions/set-default`                         | `{selection:Selection \| null}`                                     | `{selection}`                                               |
| POST `/model-providers/actions/summarize-notes`                     | `{notes}`（非空白，UTF-8 最多 48 KiB）                              | `{summary:string}`；单次纪要摘要                            |

`ProbeStatus = {status:'passed' | 'failed' | 'not_tested',latency_ms:number | null}`。

`credential` 为 `{action:'keep'}`、`{action:'replace',api_key:'…'}` 或 `{action:'clear'}`；省略等同 keep，空输入不删除。修改地址不可静默将旧 Key 发往新地址；未保存地址的两种检测都必须显式提供新 Key 或明确不发送 Key。接口连通性检测通过受控出站路径请求 `GET {base_url}/models`，仅在请求成功并收到兼容 JSON 响应时返回 passed；不保存配置或同步模型，成功不保证任何模型可用。同步只使用已保存配置、网络前后比较版本，失败不删除模型；模型检测必须提供 `model_id`，用合成内容，不创建 Run、不发历史或调用业务工具，按实际执行的文本流、合成工具往返与 usage 结果分别报告，检测整体无法完成返回脱敏失败 envelope。列表出现模型不保证 Key 具有调用权限或流式/工具可用。

上下文窗口和最大输出是可空正安全整数（单位 token）；null 沿用部署默认，Run 接纳时冻结。`model_parameters[model_id] = {max_output_tokens,image_input}`。图片输入为 `true`（声明支持）、`false`（声明不支持）或 `null`（未声明），不启用图片上传。编辑时省略新增字段保持原值，显式 null 清除；同步只新增，不覆盖设置。模型不存在时编辑返回 404。

Along 的公开网页搜索由部署独立配置，不属于模型接入或模型检测，也不使用模型 Key。启用方式与 Bot 授权见[网页搜索指南](../guides/browser-runner.md#按主题搜索网页)。

公网模型地址仅支持 HTTPS；HTTP 仅用于部署者显式放行的本地 IP origin。出站前统一拦截不符合条件的地址，不发送 Key 或对话内容。

默认只允许本人已启用、已保存地址的接入中的模型，允许无 Key 端点；每个接入的默认独立保存。设置接入默认时同时更新全局默认；清除此接入默认时，仅当全局默认属于该接入才一并清除。停用接入清除对应全局默认但保留接入默认；删除接入或移除其默认模型同事务清除相关默认，不挑替代。认证失败 401 `UNAUTHENTICATED`，跨 owner 403 `FORBIDDEN`，本人资源不存在 404 `NOT_FOUND`，字段无效 400 `VALIDATION_ERROR`，版本竞争或选择失效 409 `STATE_CONFLICT`。

出站错误按 [outbound/errors.ts](../../apps/api/src/features/model-providers/outbound/errors.ts) 脱敏分类：400 `MODEL_ENDPOINT_INVALID`、403 `MODEL_ENDPOINT_BLOCKED`、504 `MODEL_PROVIDER_TIMEOUT`，以及 502 的 `MODEL_PROVIDER_CONNECTION`、`MODEL_PROVIDER_AUTHENTICATION`、`MODEL_PROVIDER_UNSUPPORTED`、`MODEL_PROVIDER_INCOMPATIBLE`。不返回原始 provider body、header、请求内容或 SDK 异常。

检测发生脱敏连接/鉴权/超时等错误时不会返回上游原文或草稿密钥；有模型 ID 但模型 transport 未配置时返回 `503 NOT_READY`。草稿请求的 Key 不持久化，地址或凭据也不改变已保存配置。生产推理与检测使用同一 SDK 工厂和受控出站路径。

`POST /conversations/messages` 接受可选 `model_selection:Selection`；首次接纳按 Bot 配置（null 则本人默认）确定实际模型并冻结配置与版本。显式消息选择须与实际选择一致，否则 409 `STATE_CONFLICT`，不能借其覆盖 Bot 配置。显式选择进入请求哈希；同 owner 同键同意图补读原 Run 的已持久事件（即使仍 running），不再次解析当前默认或启动执行；同键异意图冲突。持久前缀可为空，需要继续跟随时使用 Run events GET。详情和历史列表 `model_selection` 为 `{state:'available',provider_id,provider_name,model_id}`、`{state:'legacy_unavailable'}` 或 `{state:'not_applicable'}`，只读原冻结事实。SSE 响应通过 `X-Conversation-Id` 和 `X-Run-Id` 定位对应会话及 Run，响应头不替代读取授权。

模型接入的代码及测试属于现行实现；真实供应商的完整验收任务见 [OpenSpec change](../../openspec/changes/add-model-provider-settings/tasks.md)。
