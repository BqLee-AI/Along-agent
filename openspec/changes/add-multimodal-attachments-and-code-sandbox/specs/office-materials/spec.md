## ADDED Requirements

### Requirement: 常见办公文档的服务端受控解析与有界低信任摘要

在完整保留资料页纯前端 5 列任务 CSV 统计/对比面板（#158）与受管工作区严格 UTF-8 文本基线不变的前提下，系统 SHALL 为聊天二进制附件提供服务端受控办公文档解析能力，支持 PDF（文字层与页码索引）、XLSX（多 Sheet、维度与缓存值/公式文本）、DOCX（标题、段落与表格）及任意列 UTF-8/BOM CSV。解析器 SHALL 强制校验文件魔数与解压展开上限、禁用 XML 外部实体与 DTD，并执行单文档内存与时间硬上限；纯扫描图片或无文字层 PDF SHALL 如实标记为 `no_extractable_text` 而不伪装为空文档或隐式调用外部 OCR。初始注入模型上下文的解析结果 SHALL 仅为有界低信任摘要与预览，默认隶属 `{E, P}`（`external_untrusted` + `private_local`）多来源集合并显式标注截断状态与覆盖范围，完整区间通过只读切片工具分页回取。设计见 [design/28](../../../../../docs/design/28-multimodal-attachments-and-code-sandbox.md) §4.3 与 [design/24](../../../../../docs/design/24-native-office-delivery.md) §1–§2。

#### Scenario: 多格式真实办公文档解析与任意列 CSV 兼容（D8/D10）

- **WHEN** 用户在对话上传多页含文字 PDF、多 Sheet XLSX、含表格 DOCX 或任意自定义列头的大 CSV
- **THEN** 服务端准确提取对应结构化元数据与有界文本预览，超长内容显式标注 `truncated: true` 与覆盖页码/Sheet/行范围，任意列 CSV 不受 #158 固定 5 列限制

#### Scenario: 畸形压缩包与扫描件 PDF 的安全处理（D8/D10）

- **WHEN** 上传 Zip Bomb 畸形 XLSX/DOCX、含外部实体引用的 XXE XML 包、魔数与声明 MIME 不符的文件，或无文字层的纯扫描件 PDF
- **THEN** Zip Bomb、XXE 与魔数不符文件在内存与时间边界内被安全拒绝并记录类型化解析失败，不造成进程 OOM 或宿主机文件读取；纯扫描件 PDF 如实返回 `no_extractable_text` 且明确告知用户当前不含 OCR 识别能力

#### Scenario: 既定纯前端任务表对比面板与工作区基线零回归（D1/D8）

- **WHEN** 用户继续使用资料页纯前端 5 列任务 CSV 单表统计、两版对比及可选纪要摘要，或在受管工作区执行 `workspace_read` / 精准替换
- **THEN** 资料页仍完全在浏览器内确定性计算且不创建服务器附件或 Run，工作区文本基线仍遵守严格 UTF-8 与 ≤ 240,000 字节精准替换合同，两者行为与既有测试全部零回归
