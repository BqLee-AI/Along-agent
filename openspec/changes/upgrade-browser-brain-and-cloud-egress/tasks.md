## 1. Phase 1-1：云端出口止血与批量静态资源放行（0 迁移）

- [x] 1.1 在 `apps/browser-runner/{http,public-page,interactive-egress,interactive,egress,runner}.mjs` 中实现受控 `gzip`/`br` 解压、分类响应限额（文档/脚本/JSON 4 MiB、图片/字体 8 MiB）、真实网络字节/解码内存峰值计量、并发背压与细粒度错误码分类（固定公开读页与 CSV 报告维持原限额不变）
- [x] 1.2 在 `interactive.mjs`、`interactive-egress.mjs` 收集被拦外部静态资源依赖摘要，实现无关遥测静默抑制与按组批量精确资源放行（保留无凭据、不提升为站点写权限及 SSRF/DNS/TLS 硬约束）
- [x] 1.3 更新 `packages/contracts/src/browser-use.ts`、`apps/api/src/features/conversations/browser-use.ts` 与 `apps/web/src/features/conversations/view/browser-task-panel.tsx` 支持资源依赖汇总展示与一键批量放行，同步更新 `apps/web/test/` 严格契约夹具
- [x] 1.4 补齐 `apps/browser-runner/test/` 确定性与真实 Chromium 回归测试（含压缩炸弹/超限有界失败、SSRF/DNS/TLS 零退化，所有测试 HTTP server 先 `close()` 再 `closeAllConnections()`）

## 2. Phase 1-2：双轨共用大脑（感知、脱敏视觉复用 `#424`、动作原语与预算投影）

- [ ] 2.1 在 `apps/browser-runner/{browser-dom,browser-pipe,interactive}.mjs` 升级感知为 Accessibility Tree + DOM + 布局命中融合（支持开放 Shadow DOM、非语义可点击控件推断、区域/增量观察、截断提示与 `1280×800` 视口）
- [ ] 2.2 在 `apps/browser-runner` 实现确定性局部遮盖截图（密码/OTP/输入值/未授权 iframe 涂黑 + 变更竞态复核 + 脱敏后 Set-of-Mark 标号，无法证明安全时回退整页禁图）
- [ ] 2.3 在 `apps/api/src/features/model-providers/inference/sdk-context.ts` 与 `apps/api/src/agent/runtime/{runtime-context,snapshot}.ts` 将浏览器脱敏截图直接接入 `#424` 多模态视觉通道（冻结 `image_input` 协商、4 MiB 多模态 HTTP 例外且 `init?.body === body`、历史轮次退化为占位文本、PG 与 `snapshot v4` 零 base64 落库）
- [ ] 2.4 在 `browser_use` 独占动作 schema 内补齐 `hover`、`wait_for`、容器/横向滚动、`forward`/`reload`、有限组合键、原生 dialog 观察与显式处理、结构化 `extract`，实现同文档节点身份复核与 ≤4 步有界连贯动作；绝不向普通对话 `DELEGATION_TOOL_IDS` 暴露新动作
- [ ] 2.5 实现浏览器专用历史观察投影（兼容 `snapshot v4` 整批函数组投影语义）与独立浏览器步数预算（初始试验 40 轮）及死循环检测

## 3. Phase 1-3：人话一键「批准并继续」与固定可信释放

- [ ] 3.1 在 `apps/api/src/features/conversations/browser-use.ts` 与 `browser-task-panel.tsx` 实现基于冻结请求的可读业务摘要与一键「批准并继续」（收敛在浏览器自有确认恢复链路，不改公共 `features/approvals/` 骨架，保留 `seen_content + presentation_hash` 精确核对与两阶段事实）
- [ ] 3.2 在 `apps/api/src/agent/runtime/runtime-loop.ts` 实现浏览器批准恢复后由可信 Runtime 直接执行绑定原批准的固定 `release`（保留一次性许可消费、2 秒最终派发窗口、取消优先与 `unknown` 零重发）
- [ ] 3.3 补齐真实 PG16 并发批准/恢复/取消竞态与独立计数服务端集成测试（未批准/拒绝/先取消 = 0 次，并发重复点击最多 = 1 次）

## 4. Phase 1-4：免手切模式自然触发、Bot 默认常用权限与缺权限引导

- [ ] 4.1 在 `apps/api/src/agent/run/{admit-message,admission/allowlist}.ts` 与 `apps/web/src/features/conversations/` 支持普通聊天在包含明确公开 HTTPS 链接或明确交互浏览请求且 Bot 获准时自然进入浏览器链路（保留显式快捷入口兼容，不向普通闲聊注入 `browser_use` schema）
- [ ] 4.2 在 `apps/web/src/features/conversations/view/personal-bot-settings.tsx` 为新建 Bot 默认预选常用权限（提醒、偏好、记忆、公开搜索与网页读取，浏览器就绪时含 `browser_use`），确保既有旧 Bot 配置不受影响
- [ ] 4.3 实现缺权限按需清晰回复与界面直达 Bot 设置开启引导（不污染普通对话固定系统提示词预算，保住 `scripts/ci/host-waiting-followup-smoke.ts` 审批恢复 token 余量）

## 5. 文档同步、真实验收与归档

- [ ] 5.1 原地更新 `docs/design/26-general-browser-use.md` 与 `docs/README.md` 索引，保持长期文档与规范一致
- [ ] 5.2 运行完整门禁与真实路径验收：`bun run verify`、`bun run test:contracts`、`bun run test:integration`、`scripts/ci/host-waiting-followup-smoke.ts`、`apps/api/test/browser-extension-isolation.test.ts` 与真实公网多域站点矩阵验收
- [ ] 5.3 收口 PR 执行 `openspec archive upgrade-browser-brain-and-cloud-egress`、`bun scripts/check-docs-links.mjs` 与 `openspec validate --all --strict`，并写 `Closes #426` 或对应 Phase 收口引用
