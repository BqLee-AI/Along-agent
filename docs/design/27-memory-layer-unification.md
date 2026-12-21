# 27. 记忆层统一读取、工具边界与演进设计

> 状态说明：本文覆盖 Phase 2 正式设计（`Proposed` 与 `Deferred` 项未经实施批准不视为已落地）。文中 `Observed` 现状基于仓库源码及离线基线评测（独立拆分于 `chore/memory-benchmark` 分支）的实测结果。

## 1. 结论与范围

仓内下线本地 Python embedding 服务后，记忆层完全运行在 PostgreSQL 之上。当前系统实际存在三类数据：会话压缩上下文（`compact_summaries` / `r3_context_freezes`）、显式便签记忆（历史表名 `r3_memories*`）和账号共享记忆（`account_memory_*`）。

Phase 1（P0/P1）已经通过共享词法提取（[lexical.ts](../../apps/api/src/features/memory/recall/lexical.ts)）、编号完整边界优先、Bot 人设词降权、批量锁序修复与意图路由对齐，解决了最突出的词法漏召回、人设污染与「你记得我吗？」误截断问题。

Phase 2 的核心判断有四条：

1. **统一读取体验，不急于物理合表**：建立单一的受控读取编排合同，让显式便签与账号共享记忆按各自授权规则完成校验后再合并排序与展示；保留两套物理表和独立生命周期，避免在来源、撤权和遗忘指纹语义未对齐前强行迁移。
2. **工具型任务不直接注入原始账号记忆**：保留“能读个人记忆 ≠ 能把私密事实自由拼进搜索词、工作区文件或外部通道”的安全内核；通过显式披露分级与受控流程演进，而不是放开全工具模型读取完整账号记忆。
3. **彻底告别 `R3` 业务命名**：对内对外统一使用“会话压缩上下文 / 显式记忆 / 账号共享记忆”三组领域术语；内部代码与文档优先收口，HTTP 路由与持久协议字段按兼容窗口演进，物理表更名推迟至存储边界最终收敛时再评估。
4. **坚持 PostgreSQL 唯一事实源，不引入 Redis；`pgvector` 按证据门槛准入**：在完成词法基线与独立留出集验证前，不默认开启向量检索，不重建仓内 Python 编码容器。

本设计**不包含** Redis 缓存引入、计费/配额重设计，也不修改已合并的 `infra/migrations/` 历史迁移文件。

---

## 2. 现状与问题（Observed）

当前运行链存在两条相互隔离的记忆路径（均已通过离线基线评测在 PostgreSQL 16 上复现）：

```text
用户请求
  ├─ 路径 A（准入自动注入）：admit-message.ts
  │    └─ allowlist.every(permitsMemoryContextTool) || isAccountMemoryAdvice(text)
  │         ├─ 命中 → 冻结 account_memory_run_context → model.ts 注入 account_memory 并收窄工具为本地只读
  │         └─ 未命中（复合工具任务 / 非兼容工具 Bot）→ 完全不注入账号共享记忆
  │
  └─ 路径 B（工具主动召回）：handlers.ts -> service.ts
       └─ 仅读写 r3_memories*（显式保存 / compact 候选 / 手动便签）
            └─ 完全不可见 account_memory_items；开启 chat 学习时仅异步入队 account_memory_learning_jobs
```

### 已证实的四大结构性问题

| 问题                     | 实测现象（Observed）                                                                                                                                        | 根因                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **双库双向不可见**       | 关闭自动学习时，仅写入显式库的事实在账号注入 0 命中；仅写入账号库的唯一编号在 `recall_memories` 工具 0 命中                                                 | 两条读写路径各自查询独立表，没有统一的受控只读编排层                    |
| **工具型任务个性化缺失** | 带业务工具的请求（如「按我平时习惯查竞品」「把演示要点写到工作区」）在 `full_tools` 下账号记忆注入率为 0%                                                   | 现有隔离是二元开关：要么注入并剥离全部外部/写入工具，要么整条记忆不注入 |
| **命名与预算口径割裂**   | `r3_` 阶段代号同时覆盖压缩上下文和显式记忆；显式记忆占 `/api/v1/memories` 根路由，账号记忆在子路径；冻结上限在代码与文档中混用 4 / 5 / 8                    | 历史阶段演进叠加，缺少统一的领域口径与披露预算合同                      |
| **纯语义零重叠缺口**     | P0/P1 修复词法后，R1/R2/R3/R5 显著提升，但真正零词面重叠的语义改写（如「高铁二等座 → 去上海买什么票」「两只布偶猫 → 宠物寄养」）与跨语言概念查询仍为 0 命中 | 词法与 2-gram 无法跨越无共同字面的语义鸿沟                              |

---

## 3. 设计驱动力与不可突破的不变量（Required）

1. **授权归各自数据拥有者**：统一检索不能变成“绕过权限的快捷通道”。显式记忆与账号共享记忆的来源核验、有效期、修订号、模型目的地 `binding_epoch`、办公文档权限和遗忘抑制指纹必须各自强制执行。
2. **低信任资料原则不变**：任何召回结果仅作历史证据，不得授予工具执行资格、改写审批冻结内容或伪造确认。
3. **信息流防外泄**：只要存在自由文本外发出口（公网搜索 query、外部 HTTP、工作区写文件、邮件/微信投递、再次保存记忆），就不能仅靠系统提示词指望模型“自觉不外泄”。
4. **取消/撤权/遗忘立即生效**：停止召回、遗忘、更正、来源撤权和模型绑定变更必须在下一次出站与首次交付前即时生效，不得依赖异步删缓存或异步删向量。
5. **诚实的状态表达**：`literal`、`semantic`、`unfiltered` 必须严格区分；无答案必须允许返回空集，降级或覆盖不完整不得伪装成“确认无记忆”。

---

## 4. 建议方案（Proposed）

### 4.1 双库受控统一读取合同（不物理合表）

保留 `r3_memories*`（显式便签）与 `account_memory_*`（账号共享认识）两套物理表和独立写入生命周期，在 `apps/api/src/features/memory/` 内新增唯一的统一只读编排入口 `readUnifiedMemoryCandidates`：

```ts
export type MemoryStoreKind = 'note' | 'account';
export type MemoryMatchKind = 'exact_id' | 'literal' | 'semantic' | 'recent_context';

export interface UnifiedMemoryCandidate {
  /** 复合权威身份：任何冻结、去重、复核和回执都必须携带完整三元组。 */
  ref: {
    store: MemoryStoreKind;
    id: string;
    revision: number;
  };
  matchKind: MemoryMatchKind;
  /** 归一化排序层级：exact_id > literal/semantic > recent_context。 */
  rankTier: 0 | 1 | 2;
  score: number;
  title: string | null;
  scope: string | null;
  content: string;
  updatedAt: string;
  /** 仅标明可追溯来源摘要，不向模型暴露原始办公正文或跨库提权句柄。 */
  sourceSummary: {
    kind: 'manual' | 'explicit_chat' | 'compact' | 'learned_chat' | 'learned_office' | 'webpage';
    readable: boolean;
  };
}

export interface UnifiedMemoryRecallResult {
  items: UnifiedMemoryCandidate[];
  /** 区分相关命中与近期兜底背景，调用方不得把 recentBackground 伪装成相关事实。 */
  recentBackground: UnifiedMemoryCandidate[];
  completeness: 'complete' | 'degraded' | 'incomplete';
  omittedStores: Array<{
    store: MemoryStoreKind;
    reason: 'policy_blocked' | 'binding_mismatch' | 'unavailable';
  }>;
}
```

#### 运行机制与必须守住的边界

1. **按调用场景显式声明 `allowedStores`**：
   - 只读问答 / 纯建议 Run：允许 `['account', 'note']`（注：Phase 2A 先交付统一只读搜索编排 `readUnifiedMemoryCandidates` / `GET /api/v1/memories/search` 与 Run 级相关命中/近期背景分离；只读 Run 内跨库自动注入显式便签安排在 Phase 2B），同时对两库各自跑完 owner、状态、有效期、`binding_epoch` 和办公来源校验，再按 `rankTier ASC, score DESC, updatedAt DESC` 合并截断。
   - 工具型 Run 内的 `recall_memories` 工具：默认仍只允许 `['note']`；只有满足 §4.2 的受控披露策略时，才可返回标记为可外带/只读摘要的 `account` 候选，**且永远不允许通过 `read_memory_source` 反查账号记忆背后的原始办公文档**。
2. **禁止隐式提权与跨库伪合并**：
   - 显式便签不会因统一检索自动变成账号共享认识。
   - 当同一事实因聊天学习同时存在于两库时，展示层可按文本规范化去重，但冻结上下文与回执必须保留对应的完整 `(store, id, revision)` 列表，保证任一侧更正/遗忘/撤权都能独立触发重新校验。
3. **分离“相关命中”与“近期背景”**：
   - 无相关命中时 `items` 必须为空（`[]`），不再把最近 5 条直接混入 `items` 导致 100% 负例污染。
   - 仅当调用方显式请求背景补全（如个人画像泛问）时，将最近条目放入独立的 `recentBackground` 字段，并带独立上限与明确标注。
4. **统一预算与冻结上限口径**：
   - 将现有混用的 `4 / 5 / 8` 收敛为一套显式常量并同步回文档：单次 Run 冻结相关候选上限 `8` 条（其中 `recentBackground` 至多 `4` 条，仅在 `items.length < 4` 且命中个人语境提示时补齐）；常事（standing）维持精确冻结 `4` 条；工具单次返回总字节上限维持 `220 KB`。

### 4.2 工具型任务使用长期记忆的安全边界

直接把完整账号共享记忆塞进全工具模型存在不可接受的隐私外泄风险（模型可以把私人敏感事实直接写进搜索引擎 query、工作区文件或微信投递）。Phase 2 采用**两段式受控演进**，而非简单放开二元开关：

#### 阶段 2A（优先落地，最小安全改动）

1. **引入记忆披露等级（`disclosure_scope`）**：
   - 默认值 `private_readonly`（沿用现有最严边界：仅允许本地只读工具，禁止带出到搜索/写文件/外部通道；历史存量条目全部默认为该级别）。
   - 新增用户显式可选级别 `work_preference`（仅限用户手动标记或明确确认的通用工作偏好，如“回答用中文要点”“周报按三段式排版”“演示先讲版本变化”——不含个人敏感信息、第三方联系人或办公文档派生结论）。
   - 在工具型 Run 中，只有 `disclosure_scope = 'work_preference'` 且来源为本人手动确认（非未核验办公文档）的条目，才允许以低信任风格偏好注入；其余 `private_readonly` 条目继续维持现有工具收窄边界。
2. **明确 `r3_readonly` 工具集的定位**：
   - 将 `read_memory_source` 限制为仅凭 UUID 读取已有显式便签原文（无自由文本外发），但 `recall_memories` 在开启外部编码器时存在把自由文本 `query` 发往编码服务的通道，因此继续由策略层显式控制，不默认混入 `permitsMemoryContextTool` 白名单。

#### 阶段 2B（需要多步工具与私人记忆协同的复杂任务，按需启用）

- 采用**“本地规划/脱敏与外部执行隔离”**：外部搜索/写文件工具调用不得直接读取 `private_readonly` 账号记忆；若任务确需结合私人记忆再整理外部检索结果，拆分为两步——先在不注入私人记忆的受限步骤完成外部检索并落为已接受工具观察，再在剥离外部工具的最终总结步骤注入经复验的账号记忆产出回复。
- 暂停、恢复、重试与历史回放必须复验原冻结集合的 `(store, id, revision, disclosure_scope)` 与 `binding_epoch`，不得借恢复扩大工具或披露面。

### 4.3 命名、路由与物理表收敛

| 层次               | 现状命名                                                        | 统一目标命名                                                                                                                                                                            | 迁移策略                                                                                            |
| ------------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **文档与领域术语** | R3 上下文 / R3 短期记忆 / 账号共享认识                          | **会话压缩上下文** / **显式记忆** / **账号共享记忆**                                                                                                                                    | 已在 Phase 1 启动，Phase 2 同步全部设计与 OpenSpec 说明                                             |
| **代码内部符号**   | `R3_MEMORY_TOOL_IDS`、`r3-context.ts`                           | `MEMORY_TOOL_IDS`、`compact-context.ts`                                                                                                                                                 | 内部逐步替换，保留 wire tool ID（`remember_memory` / `recall_memories` / `read_memory_source`）不变 |
| **持久化快照字段** | `frozen_context.r3_context`                                     | 兼容读取 `r3_context`，协议升级时再切 `compact_context`                                                                                                                                 | 禁止破坏已落盘历史 Run 读取                                                                         |
| **HTTP 路由**      | `/api/v1/memories`（显式）与 `/api/v1/memories/account`（账号） | 新增统一只读查询端点 `/api/v1/memories/search`（走 `readUnifiedMemoryCandidates`）；管理写路由保持职责清晰（显式便签与账号记忆分开管理或按 `scope` 明确区分），变更同步 OpenSpec 与前端 | 避免无收益的破坏性改路径                                                                            |
| **物理数据库表**   | `r3_memories*`、`account_memory_*`                              | **本阶段保持分表**                                                                                                                                                                      | 物理合表前置门槛见下方                                                                              |

**物理合表前置证明门槛（满足全部条件前不合表）**：必须书面证明单表模型能无损表达并迁移：① 显式来源（conversation/message/summary）与办公学习证据（version/permissionVersion/epoch）；② 停止召回（保留正文可审计）与彻底遗忘（擦除正文但保留 `suppressed_sources` 指纹）；③ `r3_memory_revisions` 不可变触发器与 `account_memory_items` 主题归并键；④ `0074` RLS 策略、升级基线与停机回滚演练。

---

## 5. `pgvector` 准入条件与 Redis 排除决策（Deferred）

### 5.1 为什么不引入 Redis

- **实测无瓶颈**：在单用户 100～1,000 条规模下，修复后的 PostgreSQL 词法检索 P50 为 20～85ms（主要开销为容器本地连接往返），远低于 LLM 推理耗时（秒级）。
- **一致性与安全成本不划算**：记忆层核心诉求是“遗忘/撤权/更正/模型绑定变更立即生效”以及 PostgreSQL 角色分离 + fail-closed RLS 隔离。引入 Redis 会额外制造跨租户缓存键隔离、失效竞态与运维状态面，却解决不了词法、路由或语义质量问题。
- **重开条件**：仅当完成 PostgreSQL SQL/索引优化后，真实多租户并发压测证明只读记忆查询成为数据库 CPU/连接池主要瓶颈，且能给出经过验证的失效一致性与租户隔离方案时，才重新评审缓存层。

### 5.2 `pgvector` 启用准入的 7 条硬门槛

仓库已保留可选的 [semantic.ts](../../apps/api/src/features/memory/recall/semantic.ts) 与 `r3_memory_vectors` 表（迁移 `0032`）。Phase 2 决定的是**何时以及如何把语义召回正式接到统一长期记忆层**，必须同时满足以下条件才可开启：

1. **词法基线稳固**：完成短词边界、精确编号主排序层级与无答案误报收口，形成可信对照基线。
2. **独立留出集证伪词法上限**：使用不同于开发调参夹具的独立标注集（建议 ≥ 100 条真实中文/跨语言查询），证实“零词面重叠的语义改写与跨语言查询”在真实使用中占比显著。
3. **混合检索净增益达标**：在相同 Top-K 下，“编号优先 + 词法 + 向量 RRF 融合”相比优化后词法基线显著提升 Strict Recall 与 MRR，且无答案负例误召回率与编号串扰率不退化。
4. **向量严格绑定修订与资产版本**：向量行绑定 `(owner_id, store, memory_id, revision, encoder_binding_sha256, dimension)`，始终作为可重建派生索引，不充当权限或存在性依据。
5. **外部编码纳入出站授权边界**：优先复用远端兼容 `/v1/embeddings` provider，**不重建仓内 Python 编码容器**；但每次编码请求属于数据出站，必须纳入账号的 `binding_epoch` / 供应商授权校验，严禁借语义召回把受限账号记忆发往未授权第三方。
6. **实时过滤优先于向量检索**：停止召回、遗忘、过期、更正和撤权必须先于向量打分过滤，不得依赖异步清理旧向量兜底安全。
7. **离线异步索引与诚实降级**：写入/学习完成后由 Worker 后台异步补齐向量，移除查询路径上的同步阻塞式 `indexMissing` 编码；编码器超时、不可用或索引未覆盖全量时自动降级为词法检索，并如实返回 `degraded` / `incomplete`。

---

## 6. 分阶段实施与验证

| 阶段                  | 交付内容                                                                                                                                                                                                                                             | 独立验证标准                                                                                                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Phase 1（已完成）** | 意图路由冲突修复、共享 `lexical.ts`（编号边界/短词/多词/人设降权）、批量锁序修复、内部常量去 `R3`、离线 Benchmark                                                                                                                                    | 37 项记忆单测+集成测试全绿；`oxlint`、`build:api`、`depcruise` 0 违规；Benchmark A1 6/6 全通、R2 显式记忆 0%→100%、强人设 MRR 0.156→1.0、S1 0 泄漏                                                                             |
| **Phase 2A**          | `readUnifiedMemoryCandidates` 与 `GET /api/v1/memories/search` 统一只读编排、`items`/`recentBackground` 在搜索与 Run 投影中显式分离、统一预算常量、显式 `disclosure_scope`（`private_readonly` vs `work_preference`）及默认授权 `binding_epoch` 对齐 | 统一搜索跨库命中且 `limit=1` 去重保留全部权威引用；`private_readonly` 在全工具 Run 中 0 外泄；`work_preference` 在工具型 Run 生效且不剥离合法工具；持锁等待跨有效期、运行中降级撤权、旧快照 fail-closed 与默认授权复验全部通过 |
| **Phase 2B（按需）**  | 只读 Run 跨库自动注入显式便签、外部检索与私人记忆两步隔离执行、对应 OpenSpec 变更；独立留出集评测 + 异步 `pgvector` 混合检索实验（满足 §5.2 全部 7 条门槛后开启）                                                                                    | 独立留出集 A/B 报告证明混合检索净增益、误报受控、P95 延迟满足预算且降级状态如实上报                                                                                                                                            |
