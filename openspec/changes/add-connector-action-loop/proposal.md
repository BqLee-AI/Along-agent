Issue: #400

# 让对话和常事提出可逐项核对的外部行动

## Why

只读 IMAP 和飞书本人只读授权能支撑资料核对，不能授权向他人发信或改共享资源。私人草稿也不能证明外部操作发生。需要把提案、本人决议、实际执行和上游回执区分开，让同一份批准既不能被资料指令替代，也不能在网络不确定时重复使用。

## What Changes

- `approvals` 统一保存外部行动的完整冻结预览、本人决议与一次许可，明确未知结果的核对边界。独立提醒确认和受管文档批准不改用新协议。
- `office-materials` 的禁写约束保留在 IMAP 和只读 provider；`email-connectors` 与 `office-connectors` 提供独立可撤的邮箱写授权和飞书日历、文档写用途。`tool-gateway` 允许有界查邮件和提议，不向模型开放确认或执行能力；与 #397 对齐，不以其上线为前提。
- `agent-runtime` 将获准邮箱纳入主动评估；常事仅在本人明确启用时按证据产生待核对提案。后台暂停阻断新的外部行动确认与执行，不阻断拒绝或提醒取消。私人草稿、决议、投递及实际写入分别留证。

Spec：`docs/design/04-five-seams-contract.md` §3、§6；`docs/design/06-approvals-confirmation-gate.md` §4–6、§11；`docs/design/20-goal-scoped-delegation.md` §1–4、§6–8；`docs/design/connectors-and-office.md`「外部行动」及 `docs/design/proactive-and-oversight.md`「常事行动提案」。

## 非目标 / Deferred

不做免确认外发、跨系统全有或全无、通用推送或 IM 入口。不改变只读 IMAP、机器人读单篇文档或腾讯纪要提交的合同。Phase 2 才评估 Google Workspace、Microsoft 365 OAuth2 与常事有界多步只读检索。提案不启用写权限。
