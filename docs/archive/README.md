# 历史归档

这里保存旧设计、产品拆分、Agent 说明、阶段计划、参考资料和带日期的验收记录。它们只说明记录时的背景、代码与验证环境；旧命令、链接和权限假设不能作为现行操作指南。请从[文档中心](../README.md)查阅现役机制和行为契约。

- `design/`、`agent/`、`prd/` 和 `references/` 保留被取代或合并的说明。旧 ADR 的固定引用由原路径引导至对应快照。
- `plans/` 记录阶段性取舍，不是承诺的路线图。新工作以 GitHub Issue 界定范围。
- `verification/` 保存历史验收摘要。脱敏原始 JSON 已从工作树移除，可用 `git log --all -- docs/verification/<文件名>` 找到删除前的版本，再用 `git show <版本>:docs/verification/<文件名>` 查阅。

归档只读，不追随现役目录改名。新验收证据放在 PR、CI 日志或 Release，保留版本、命令、结果和未覆盖范围，不再提交原始转储。OpenSpec 变更由特性负责人按独立收口流程归档。
