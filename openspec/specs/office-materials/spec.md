# office-materials Specification

## Purpose
TBD - created by archiving change compare-local-task-lists. Update Purpose after archive.
## Requirements
### Requirement: 本地任务清单比较

系统 SHALL 在资料页提供两份任务 CSV 的本地比较，并从同一结果展示分类计数及生成 Markdown 下载。只读本人显式选择的旧版和新版；不上传、不改写、不持久化文件或报告，不调用模型，不创建 Run。既有单表统计不变。

#### Scenario: 按任务 ID 比较两版

- **WHEN** 本人选定两版有效清单并比较
- **THEN** 系统按去首尾空白后的 `task_id` 精确匹配，保留前导零和大小写；仅新版出现的列为新增，仅旧版出现的列为新版缺失；两版都有且两个日期均非空、新日期更晚的列为延期；两版都有且状态从非 `done` 变为 `done` 的列为本次完成。同一任务符合两个分类时分别计数；新版缺失不推断删除，新增即完成不算状态迁移

#### Scenario: 下载可复算结果与空结果

- **WHEN** 本人查看并下载比较结果，包括两版没有变化的情况
- **THEN** 摘要和 Markdown 的分类数量一致，文件列明任务 ID、标题和延期日期或完成状态的前后值；分类内按任务 ID 的确定性顺序排列，空分类显示无变更。文件内容只作为文本，不解释为命令或 HTML

#### Scenario: 一份清单无效

- **WHEN** 任一版不是符合现有固定列的 UTF-8 CSV，超过每份 1 MiB 或 5000 条记录，有空或重复 ID、非法非空公历日期，或状态不在 `todo`、`in_progress`、`done`、`canceled`
- **THEN** 页面指出旧版或新版出错，不展示部分比较结果或旧报告的下载入口；空日期本身不是错误

#### Scenario: 材料变更不保留旧结果

- **WHEN** 本人在计算中或完成后替换任一文件、清除材料或刷新页面
- **THEN** 不再展示上一组文件的结果或下载入口，不恢复迟到结果，也不回收用户此前下载的副本

