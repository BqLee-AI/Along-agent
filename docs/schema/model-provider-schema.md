# 模型接入数据合同

`model-providers` 持有本人接入配置、配置版本、模型选择、Run 绑定及账号后台推理计量。DDL 真源为 [0028](../../infra/migrations/0028_model_providers.sql)、[0037](../../infra/migrations/0037_model_context_windows.sql)、[0038](../../infra/migrations/0038_model_provider_defaults.sql)、[0046](../../infra/migrations/0046_model_parameters.sql)、[0062](../../infra/migrations/0062_account_memory.sql)、[0068](../../infra/migrations/0068_assistant_oversight.sql)、[0069](../../infra/migrations/0069_standing_tasks.sql)。接口与出站边界见 [模型设计](../design/22-model-provider-settings.md) 与 [模型 API](../api/model-providers.md)。

## 配置与冻结绑定

| 关系                          | 字段与不变量                                                                                                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model_providers`             | 本人接入身份、名称、启用状态、`current_version_id`、软删除时间及可选 `default_model_id`；复合 FK 保证当前版本与本 owner/provider 一致，默认模型属于本接入                                                  |
| `model_provider_versions`     | 每次配置变化产生独立版本，保存 base URL、认证密文和撤销时刻；`(id,owner_id,provider_id)` 唯一。replace 不撤销旧凭据，显式 clear/delete 可以撤销旧版本                                                      |
| `model_provider_models`       | `(provider_id,model_id)` 主键，完整区分大小写的模型 ID，通过 provider 获得归属；0037 增加可空正整数 `context_window_tokens`，0046 新增 `max_output_tokens`、`image_input` 声明；0069 新增 `grant_revision` |
| `model_provider_defaults`     | 每 owner 一个对话默认，复合 FK 绑定该 owner 的接入及接入内模型。选择接入默认同时更新对话默认，停用/删除接入或移除对应模型通过用例清理受影响默认，不自动选择替代                                            |
| `model_provider_run_bindings` | 一 Run 一条不可变绑定，owner/run 与 owner/version/provider 复合 FK；保存实际 provider/name/model/version 及冻结 `context_window_tokens`，并保留历史显示                                                    |

加密凭据用 AES-256-GCM，AAD 绑定 owner/provider；`MODEL_PROVIDER_ENCRYPTION_KEY` 为进程外部提供的 base64 32 字节密钥，不存 DB。不把 URL、密文或 credential 原文暴露给历史显示或其他模块的公共投影。同步模型列表合并现有手工模型，提交前核原配置版本，不持事务等待网络。移除模型再添加同 ID 使用新 `grant_revision`，避免旧常事委托复活；它与配置版本和 Run 绑定分别表达不同授权边界。

模型选择在可信接纳事务按 owner 锁序列化，读取实际模型和接入版本，插入不可变 Run 绑定及 `run_context_policies`。策略 `model_binding` 保持 `{model,adapter_revision}`；新 Run 将 `max_output_tokens` 冻结到 `completion_cap`，未设时使用部署默认；图片声明不自动启用上传。历史上下文窗口/参数保持原样，不回填旧 Run，不由当前默认模型代替绑定版本。

执行与继续通过原绑定查版本并复验撤销状态，不用当前 provider 配置冒充原运行选择。配置改名、停用、删除之后仍可读历史冻结展示；缺绑定不能猜选默认或授予旧运行资格。旧部署导入必须明确 owner，不自动为所有账号复制共享密钥。

## 账号后台推理账

`account_inference_calls`（0062/0068）统一保存 opening/memory/service 用途的账号推理记录：UUID PK、owner、实际 provider version ID、开始时间、预留/结算 `charged_tokens`、可空 `actual_tokens`，以及实际发出状态 `dispatched` 和 `dispatched_at`。不保存提示原文、输出正文、凭据或供应商完整响应；日额度独立于单 Run 上下文 budget 和百度搜索预算。

同 owner 的配置与额度检查持事务互斥，出站前提交有界预留，发送前重新核验本人及具体用途的实际授权、冻结目的地与后台暂停（本人前台 Bot 开场不属于定时后台机会）。当前代码每日 UTC 窗口按 120000 token、64 次请求约束。实际 usage 可用于结算；未知 usage 保留预留，不用零计量消化失败成本。`dispatched=false` 表示尚未发出或已知未发出，`true` 为已发出，NULL 为未能证明是否发出（含旧账及许可提交后的不确定窗口）。行迹只展示可靠的发出事实，不从正计费倒推模型调用已发出。

## 迁移与验证入口

0028 主线建立配置结构，0037/0038 前向增加冻结窗口与接入默认，0046 增加高级参数，0069 增加模型授权代次。旧实验库若用了冲突的 0029/0030 模型迁移，不是当前主线升级基线；保留当前库与备份，不改版本账，依 [升级说明](../../infra/migrations/README.md)处置。

代码：[配置与运行绑定](../../apps/api/src/features/model-providers/)、[run-binding.ts](../../apps/api/src/features/model-providers/run-binding.ts)、[account-inference.ts](../../apps/api/src/features/model-providers/account-inference.ts)。[模型配置测试](../../apps/api/test/integration/model-providers.test.ts)、[选择接纳](../../apps/api/test/integration/model-selection-admission.test.ts)、[账号推理](../../apps/api/test/integration/account-inference.test.ts)、[常事授权](../../apps/api/test/integration/standing-authority.test.ts)覆盖本人隔离、默认清理、绑定不可变、撤销及共享额度边界。
