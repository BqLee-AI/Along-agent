# docs/AGENTS.md

维护仓库长期文档时先遵守根 [AGENTS.md](../AGENTS.md)。

## 文档归属

- **行为验收契约**：`openspec/specs/`（唯一验收权威）。
- **架构、模块与门禁设计**：`docs/design/`（新文档按领域用英文 kebab-case 命名；变更时同步 [docs/README.md](README.md) 索引）。
- **接口与表结构索引**：`docs/api/README.md`、`docs/schema/README.md`（具体字段与 DDL 以源码和 `infra/migrations/` 为准）。
- **关键决策原因**：`docs/adr/`。
- **待决事项**：`docs/prd/04-acceptance-open-questions.md`（仅在待决项或重开条件变化时更新）。
- **历史归档**：`docs/archive/`（只读历史参考，不作为现役规范来源）。

## 写作与维护约束

- **原地更新，不堆顶部补丁**：修改现有设计时直接更新正文对应段落，不在文件顶部叠加变更日志。
- **长期文档不写临时状态**：不夹带“PR 尚未合并”“某版本尚未发布”“等以后补”等临时进度；验收记录与运行证据留在 PR、CI 或 Release 中。
- 引用外部蓝图一律使用 B00–B06 / AF 代号，不复制外部产物原文；禁止在文档中提及任何无关仓库名称。
- 调整文件位置、标题或链接后，运行 `bun scripts/check-docs-links.mjs`，确保现役 Markdown 零断链。
