# office-connectors Specification

## Purpose

TBD - created by archiving change add-tencent-docs-minutes. Update Purpose after archive.

## Requirements

### Requirement: 在本人绑定空间内查找并读取文档

系统 SHALL 通过个人 token 列出本人可访问的腾讯文档空间，由用户明确选择一个空间。保存时 SHALL 向腾讯核对所选空间，且仅在打开连接表单时看到的版本仍是当前版本时保存凭据与空间编号。搜索、读取和创建 SHALL 绑定到该版本的空间。

#### Scenario: 连接验证期间发生换绑或断开

- **WHEN** 用户以打开连接表单时读取的 `revision`（初始为 `null`，其他情况为 UUID）提交有效 token，而另一个页面在上游验证期间成功绑定或断开
- **THEN** 迟到的连接 SHALL 返回 `409 STATE_CONFLICT`，`error.details.reason` 为 `TENCENT_DOCS_CONNECTION_CHANGED`，并保留当前状态。断开 SHALL 清除凭据并留下新的 UUID 版本供下次连接使用

#### Scenario: 主动换绑

- **WHEN** 用户以当前版本提交个人 token 和选定的目标空间
- **THEN** 验证成功后 SHALL 保存新版本，验证失败时 SHALL 保留当前版本及其凭据

#### Scenario: Along 账号在另一标签页切换

- **WHEN** 用户列出空间或读取原文后，浏览器的 Along 登录账号发生变化
- **THEN** 旧流程 SHALL 清除待绑定令牌、原文和草稿，不得把它们提交给新账号或新账号的默认模型

#### Scenario: 搜索并选择会议资料

- **WHEN** 用户输入关键词并明确选择一个匹配结果
- **THEN** 页面只读取该项，搜索无匹配时展示空结果，上游拒绝或响应异常时展示相应错误

#### Scenario: 文件移出绑定空间

- **WHEN** 用户尝试读取已经移出该空间的文件，或直接提交另一个空间的文件编号
- **THEN** 系统 SHALL 在取得正文之前拒绝读取

#### Scenario: 旧页面遇到断开或换绑

- **WHEN** 另一个页面断开或替换原连接后，用户在旧页面读取或提交纪要
- **THEN** 系统拒绝旧版本的请求，用户须按当前连接重新选材

### Requirement: 在同一空间交付纪要

系统 SHALL 按用户选定原文生成可编辑草稿，并仅在用户提交时在同一空间创建新文档。

#### Scenario: 审阅并创建

- **WHEN** 用户选择将正文交给默认模型生成草稿，审阅待办并提交标题和正文
- **THEN** 系统 SHALL 在绑定空间的根目录新建文档并写入提交时的正文，两步成功后页面提供腾讯文档创建回执中的有效链接

#### Scenario: 创建结果无法确认

- **WHEN** 提交后的回执无法确认外部创建结果
- **THEN** 页面提示用户先去空间核对，刷新、恢复或等待响应均不会自动再发创建请求

#### Scenario: 用户核实空间内未创建文档

- **WHEN** 发布结果不确定，且用户在目标空间按标题核对后明确表示文档未创建
- **THEN** 页面 SHALL 只解除该原文的提交限制，不发送创建请求；只有用户再次审阅并提交才创建文档。尚在等待响应的提交或已有成功回执不得解锁
