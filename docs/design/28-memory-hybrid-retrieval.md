# 28. Phase 2B 长期记忆混合检索设计（`pgvector` + 远程 Embedding API + RRF）

> 状态说明：本文为 **Phase 2B 正式技术方案（Proposed）**，尚未授权实施；文中涉及的新迁移 `0083`、环境变量、异步索引 Worker 与混合检索排序代码均属设计合同，不代表已落地。现状事实（`Observed`）均核对自当前 `feat/memory-layer-unification`（`87bf393f`）源码、Schema 与 PostgreSQL 16 基准数据。

## 1. 结论与范围

### 核心判断

1. **在 PostgreSQL 16 原生 `pgvector` 上补齐语义召回通道，不引入 Redis，不重建本地 Python 编码容器**：用统一的平台级 OpenAI-compatible `/v1/embeddings` 端点生成固定 **1024 维** 向量，在 PostgreSQL 内以 `vector(1024)` + HNSW 索引存储；未配置端点、扩展未安装或远程超时时自动平滑降级为现有词法检索，**写入与查询主路径零强依赖**。
2. **向量只是可重建派生索引，绝不越权**：向量表统一覆盖 `note`（`r3_memories*`）与 `account`（`account_memory_*`）两套长期库，按 `(owner_id, store, item_id, revision, embedding_profile)` 精确绑定修订版本并启用与主表一致的 RLS 隔离；所有召回候选仍必须经过 Phase 2A 落地的单事务原子复验（存活状态、版本号、过期时间、来源权限、`disclosure_scope`、`binding_epoch`）。
3. **混合排序坚持「精确编号 > 词法+语义 RRF 融合 > 近期背景」**：精确复合编号（如 `XQ-4792`）继续独占 `rankTier = 0`；语义通道强制设置**最低余弦相似度门槛**，防止无答案问句和语义近邻负例靠 Top-K 强行凑出误报。
4. **写入链路异步向量化，彻底移除查询期同步编码**：废弃旧 `semantic.ts` 在查询路径上同步阻塞跑 `indexMissing()` 的做法，改为提交记忆时在同一事务内写入轻量待索引队列（outbox/job 模式），由后台 Worker 批量调 `/v1/embeddings` 补齐。

### 本阶段不做什么（Deferred）

- 不改造用户级 `model-providers` 为多租户自选 Embedding 供应商（详见 §6 取舍）；
- 不修改已合并的历史迁移 `0001`–`0082`（旧 `0032_r3_memory_vectors.sql` 保留不动，新表另起迁移 `0083`）；
- 不做重排器（Cross-Encoder Reranker）和查询改写（HyDE / LLM Query Expansion），待混合检索上线后有真实排序瓶颈证据再评估；
- 不改变 `private_readonly` / `work_preference` 披露分级及工具隔离边界。

---

## 2. 现状与问题（Observed）

### 2.1 现有检索实测缺口

在 PostgreSQL 16 离线基准（[scripts/memory-benchmark/](../../scripts/memory-benchmark/)，每库 100 条有效记忆，目标置于 `old/deep` 排除近期兜底）中，Phase 1 + 2A 的统一词法内核已把精确字面（`R1`）、中文多词（`R2`）和编号对抗（`R5`）做到 **100% Strict@5**，但纯语义改写与跨语言查询存在明确上限：

| 评测桶 | 显式库（Note Store）Strict@5 / MRR / FP | 账号共享库（Account Store）Strict@8 / MRR / FP | 典型表现与漏召回案例 |
| --- | --- | --- | --- |
| `R1_exact_literal`（6） | 100% / 1.000 / — | 100% / 1.000 / — | 精确字面与编号已拉满 |
| `R2_multiword_cn`（8） | 100% / 0.838 / — | 100% / 1.000 / — | 中文非连续多词已拉满 |
| `R3_short_abbrev_crosslang`（6） | 83.3% / 0.700 / — | 83.3% / 0.833 / — | 「代码合并审查归谁管」→ `PR review` 漏召回 |
| `R4_semantic_paraphrase`（10） | **40.0% / 0.320** / — | **60.0% / 0.420** / — | 「今晚聚餐菜单哪些菜绝对不能点」→ `对花生和海鲜严重过敏`；「离家几天宠物寄养」→ `家里养了两只布偶猫` |
| `R7_no_answer_negatives`（6） | — / — / **FP 0%** | — / — / **FP 16.7%** | 通用无答案问句误报可控 |
| `R8_crosslang_and_zero_overlap`（10） | **30.0% / 0.300** / — | **30.0% / 0.308** / — | 6 条纯英文跨语言查中文记忆全部 0 命中；零重词中文改写漏召回 |
| `R9_semantic_hard_negatives`（8） | — / — / **FP 50.0%** | — / — / **FP 62.5%** | 语义近邻负例暴露出当前中文单 2-gram（`minTermMatches=1`）易靠单个公共词（如「家里」「评审」「航班」）误触邻近条目 |

### 2.2 仓库遗留向量设施为何不能直接复用

仓内虽保留着下线本地 Python sidecar 前留下的三个部件，但均不满足 Phase 2B 要求：

1. **[0032_r3_memory_vectors.sql](../../infra/migrations/0032_r3_memory_vectors.sql)**：`r3_memory_vectors` 仅覆盖 `r3_memories`，且用 `real[]` 硬编码 `cardinality(embedding) = 512`，没有原生 `vector` 列与 HNSW 索引，`account_memory_revisions` 完全无向量存储。
2. **[encoder.ts](../../apps/api/src/platform/encoder.ts)**：`validateEncoderUrl()` 强制拦截所有公网域名（`ENCODER_URL_MUST_BE_PRIVATE_ORIGIN`），协议写死私有 `/encode`、512 维、`max_tokens: 256`、`binding_sha256` 和全局并发上限 `2`，无法对接标准 `/v1/embeddings` 远程服务。
3. **[semantic.ts](../../apps/api/src/features/memory/recall/semantic.ts)**：查询时会把 owner 全部活跃 `r3_memories` 写入临时表 `memory_authorized` 并做 `real[]::vector` 顺序扫，且**没有任何余弦距离阈值过滤**（无答案查询必然硬凑 Top-K 返回），同时在查询主路径内同步循环调用 `indexMissing()`（最多阻塞 1 秒）。
4. **[compose.yaml](../../infra/compose/compose.yaml)**：数据库镜像当前为 `postgres:16-alpine`，不含 `pgvector` 扩展。

---

## 3. 设计驱动力与不可突破的不变量（Required）

1. **权限与撤权实时生效，向量绝不充当事实源**：停止召回、遗忘、过期、改版、来源撤权、`disclosure_scope` 降级和 `binding_epoch` 变更必须在下一次查询/投递时立即拦截，绝不依赖后台删向量。
2. **精确编号与现有安全边界零退化**：`R1` / `R5` 精确编号召回率保持 100%、编号串扰为 0；`private_readonly` 绝不漏进工具型 Run；跨租户 RLS 强制启用（`ENABLE` + `FORCE ROW LEVEL SECURITY`）。
3. **无答案问句与语义近邻负例不漂移**：向量召回必须带余弦相似度下限过滤，不能因为“总有最近的 Top-K 邻居”把无关记忆注入上下文。
4. **未配置或上游故障时平滑降级**：未配置 Embedding 环境变量、`pgvector` 扩展未启用、或远程 `/v1/embeddings` 超时/5xx/429 时，系统自动回落到现有词法检索，并如实上报 `completeness: 'degraded'`（或未全量覆盖时 `'incomplete'`），绝不导致对话或搜索 500。
5. **写入零阻塞、单事务外调网**：所有远程 `/v1/embeddings` HTTP 调用必须在数据库事务之外执行，禁止在持锁或 `withOwnerTransaction` 内等待外部网络。
6. **数据出站边界明确且可审计**：账号共享记忆启用远程平台级 Embedding 前，必须满足平台级隐私部署声明与显式开关；被遗忘或已停止召回的修订在出队校验时立即跳过，不再外发向量化。

---

## 4. 建议方案（Proposed）

### 4.1 整体数据流与调用链

```text
[写入 / 更正 / 后台学习]
  主事务（withOwnerTransaction）
    ├─ 写入 r3_memory_revisions / account_memory_revisions（现有逻辑不变）
    └─ 同事务写入 memory_embedding_jobs（status='pending'，仅在配置开启时由 Worker 消费）
         │
         ▼（后台 Worker，事务外 HTTP）
  POST ${MEMORY_EMBEDDING_BASE_URL}/embeddings
    ├─ model = MEMORY_EMBEDDING_MODEL, dimensions = 1024
    └─ 拿回 1024 维 L2 归一化向量 → 短事务复验修订仍存活 → UPSERT memory_embeddings（vector(1024)）

[查询（unified-recall / account-recall / note recall）]
  Phase 1（发现，事务外先算查询向量，单次 timeout <= 800ms）
    ├─ 词法通道：现有 extractLexicalQuery（编号 rankTier=0 / 短词 / 多词）
    └─ 语义通道（仅当查询非 standaloneIdentifier 且向量可用）：
         SELECT ... FROM memory_embeddings JOIN 存活主表
         WHERE owner_id=$1 AND store=$2 AND embedding_profile=$3
           AND (1 - (embedding <=> $query_vec)) >= minSimilarity
         ORDER BY embedding <=> $query_vec ASC LIMIT 24
    └─ 融合：exact_id 独占 rankTier=0；其余按 RRF(k=60) 融合词法与语义排名 → rankTier=1
  Phase 2（单事务原子本地复验，沿用 87bf393f 锁序，零远端 I/O）
  Phase 3（仅保留存活 directHit 分组、重建展示投影、全局重排并截断 limit）
```

### 4.2 平台级环境变量配置合同

默认推荐接入国内零成本的 **硅基流动（SiliconFlow）`BAAI/bge-m3`**（原生 1024 维、支持中英跨语言与 8,192 上下文），协议保持标准 OpenAI-compatible `/v1/embeddings`，可随时无改代码切换 OpenAI / 通义 / 豆包 / 私有 TEI 或 Ollama。

新增 7 个可选环境变量（全部缺省时语义检索关闭，纯词法运行，保持 100% 向后兼容）：

| 环境变量 | 必填（开启时） | 默认值 | 说明 |
| --- | --- | --- | --- |
| `MEMORY_EMBEDDING_BASE_URL` | 是 | — | OpenAI-compatible 基地址（硅基流动为 `https://api.siliconflow.cn/v1`），校验合法 `http/https` 且拒绝凭证嵌入 URL |
| `MEMORY_EMBEDDING_API_KEY` | 否 | `""` | Bearer 鉴权密钥（硅基流动需填写 API Key；自托管内网端点允许为空）；严禁打日志或入库 |
| `MEMORY_EMBEDDING_MODEL` | 是 | — | 模型标识（默认推荐 `BAAI/bge-m3`，高并发可切 `Pro/BAAI/bge-m3`） |
| `MEMORY_EMBEDDING_DIMENSIONS` | 否 | `1024` | 固定匹配表定义 `1024`；若配置非 `1024` 启动阶段即 fail-fast 报错，并在响应侧强制校验返回向量长度精确为 `1024` |
| `MEMORY_EMBEDDING_SEND_DIMENSIONS` | 否 | `false` | 是否在请求体中附带 `dimensions` 字段：原生 1024 维模型（如 `BAAI/bge-m3`）默认不传，避免非 Matryoshka 端点报 400；使用需裁剪维度的模型（如 `text-embedding-3-small` 裁到 1024）时设为 `true` |
| `MEMORY_EMBEDDING_QUERY_TIMEOUT_MS` | 否 | `800` | 在线查询单次编码超时（ms），超时立即降级纯词法 |
| `MEMORY_EMBEDDING_MIN_SIMILARITY` | 否 | `0.42` | 实验起步值（见 §4.6 校准方式），低于该余弦相似度的向量候选直接丢弃 |

**Profile 标识计算**：`embedding_profile = sha256(JSON.stringify([baseUrlOrigin, model, dimensions])).slice(0, 32)`。切换模型或端点时 `embedding_profile` 自动变化，新旧向量自然隔离，不会把不同向量空间的余弦距离混在一起比较。

### 4.3 Embedding 客户端接口（`apps/api/src/platform/embedding-client.ts`）

```ts
export interface MemoryEmbeddingConfig {
  baseUrl: string;
  apiKey: string | null;
  model: string;
  dimensions: 1024;
  sendDimensions: boolean;
  profile: string;
  queryTimeoutMs: number;
  indexTimeoutMs: number; // 默认 8000ms，供后台批量索引
  minSimilarity: number;
}

export interface MemoryEmbeddingClient {
  readonly profile: string;
  readonly dimensions: 1024;
  /** 批量编码（后台索引单批最多 16 条，按 CJK≈1 / Latin≈0.25 估算截断至 1024 tokens），返回 L2 归一化 Float32Array。 */
  embedBatch(
    texts: readonly string[],
    options: { purpose: 'query' | 'document'; signal?: AbortSignal },
  ): Promise<Float32Array[]>;
}
```

- **标准请求体**：`POST ${baseUrl}/embeddings`，JSON `{ model, input, encoding_format: 'float', ...(sendDimensions ? { dimensions: 1024 } : {}) }`；响应按 `data[i].index` 排序校验长度精确等于 `1024`、全部有限浮点数，并在客户端做一次 L2 归一化（`||v||₂ = 1`），保证不同供应商是否预归一化都不影响 `<=>` 余弦距离。
- **免费档限流适配、熔断与退避**：针对硅基流动免费档可能触发的 RPM/TPM 限流（HTTP 429），在线 `purpose: 'query'` 路径**零重试**（超时 800ms 或遇 429 立即降级词法），连续失败 5 次 / 30 秒内触发 30 秒半开熔断；后台 `purpose: 'document'` 索引采用每批最多 16 条合并请求以节省 RPM，并复用现有 `platform/scheduling/fairness.ts` 指数退避，同时尊重响应头 `Retry-After`。

### 4.4 数据库 Schema、索引与 RLS（拟议迁移 `0083_memory_hybrid_embeddings.sql`）

不触碰旧 `0032_r3_memory_vectors.sql`。新迁移遵循两项关键约束：**① 显式启用 `CREATE EXTENSION IF NOT EXISTS vector`（要求部署镜像为 `pgvector/pgvector:pg16` 或宿主机已装 `pgvector`）；② 全表强制 RLS 与 `along_app` / `along_worker` 权限对齐**。

```sql
CREATE EXTENSION IF NOT EXISTS vector;

-- 1. 统一可重建向量派生表（同时覆盖 note 与 account 两套长期库）
CREATE TABLE memory_embeddings (
  owner_id          uuid        NOT NULL,
  store             text        NOT NULL CHECK (store IN ('note', 'account')),
  item_id           uuid        NOT NULL,
  revision          integer     NOT NULL CHECK (revision >= 1),
  embedding_profile text        NOT NULL CHECK (embedding_profile ~ '^[a-f0-9]{32}$'),
  content_sha256    text        NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  embedding         vector(1024) NOT NULL,
  indexed_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, store, item_id, revision, embedding_profile)
);

-- HNSW 余弦距离索引（m=16, ef_construction=64 为标准起步参数，支持在线增量插入且无需预训练聚簇）
CREATE INDEX memory_embeddings_hnsw_cos_idx
  ON memory_embeddings
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- 覆盖检查某 owner/store 当前 profile 是否存在缺口与按修订精准清理
CREATE INDEX memory_embeddings_owner_store_profile_idx
  ON memory_embeddings (owner_id, store, embedding_profile, item_id, revision);

-- 2. 后台异步向量化任务队列（支持幂等去重、租约抢占与退避重试）
CREATE TABLE memory_embedding_jobs (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          uuid        NOT NULL,
  store             text        NOT NULL CHECK (store IN ('note', 'account')),
  item_id           uuid        NOT NULL,
  revision          integer     NOT NULL CHECK (revision >= 1),
  embedding_profile text        NOT NULL CHECK (embedding_profile ~ '^[a-f0-9]{32}$'),
  state             text        NOT NULL DEFAULT 'pending'
                    CHECK (state IN ('pending', 'done', 'skipped', 'failed')),
  attempts          integer     NOT NULL DEFAULT 0,
  lease             uuid,
  available_at      timestamptz NOT NULL DEFAULT now(),
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, store, item_id, revision, embedding_profile)
);

CREATE INDEX memory_embedding_jobs_due_idx
  ON memory_embedding_jobs (available_at, id)
  WHERE state = 'pending';
```

**RLS 与角色权限**：两张表均执行 `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` + `owner_isolation` 策略（同 `0074` 模板）；后台 Worker 仅在 `claim` 选 owner 时用系统连接读 `owner_id` 列表，随后的所有读正文、写向量和更新 job 状态全部在 `withOwnerTransaction(pool, ownerId, ...)` 内以受限角色完成。

**编码文本构造规则（Document Representation）**：
- `note`：`[category ? `[${category}] ` : ''] + content`
- `account`：`${title}\n${scope ? `${scope}\n` : ''}${summary}`（不拼接 `evidence` 原始办公正文，避免把未授权原文泄漏到嵌入文本中）

### 4.5 后台异步索引 Worker 与生命周期

新增 `apps/api/src/features/memory/embedding-indexer.ts`（挂入现有 `ROLE=worker|all` 后台循环，与 `account-learning.ts` 同构）：

1. **写入入队**：
   - `service.ts`（`remember` / `saveCompact` / `createManual` / `correct`）与 `account-store.ts`（`createManual` / `change` 非遗忘分支 / `appendRevision`）在主写入事务内，若已配置 `MEMORY_EMBEDDING_BASE_URL`，顺手 `INSERT INTO memory_embedding_jobs (...) ON CONFLICT DO NOTHING`。
   - **配置切换/历史存量补齐**：提供受限后台回填扫描（每次仅扫一小批未建当前 `embedding_profile` 向量的活跃修订并入队）及管理/维护回填入口，绝不在在线查询路径同步编码。
2. **出队与出站前复验**：
   - `claim` 使用 `FOR UPDATE SKIP LOCKED` 批量领同一 owner 最多 16 条 `pending` job（设 2 分钟租约）。
   - **调用远端 API 之前先在短事务内读最新主表**：
     - 对 `note`：检查 `status = 'active'`、`current_revision = job.revision`、`expires_at > clock_timestamp()` 且 `validateReadSource` 通过；任一不满足直接标记 job 为 `skipped`（绝不把已停止/已过期的正文发往外部 API）。
     - 对 `account`：检查 `NOT m.forgotten`、`current_revision = job.revision`、本地证据仍合法；已遗忘或已被新版本覆盖直接标记 `skipped`。
3. **事务外批量编码 + 落库前二次复验**：
   - 释放 DB 连接后调用 `embeddingClient.embedBatch(texts, { purpose: 'document' })`。
   - 拿到向量后再开短事务，复核主表修订仍为活跃当前版本后写入 `memory_embeddings` 并将 job 标为 `done`。若此期间已被遗忘/停止，直接丢弃向量并标 `skipped`。
4. **旧版本清理**：定期（或更正/遗忘后异步）清理 `revision < current_revision` 或已遗忘/过期的历史向量行，释放存储与 HNSW 索引空间；**该清理仅用于空间回收，不承担任何安全职责**。

### 4.6 双路召回、相似度门槛与 RRF 融合排序

#### 1. 何时跳过语义通道
- `extractLexicalQuery(query).standaloneIdentifier === true`（例如整句就是 `XQ-4792` 或 `ALONG-2026`）：纯精确编号查询直接只走词法通道，零延迟、零编号串扰风险。
- Embedding 客户端未配置、处于熔断打开期、或请求超时/失败：直接降级为纯词法，设置 `completeness = 'degraded'`。

#### 2. 向量检索 SQL（实时过滤在评分前生效）

以 `note` 库和 `account` 库为例，向量查询始终内联实时存活条件（绝不先裸查向量再放行无效行）：

- **Note Store 向量路**（候选上限 `ACCOUNT_CANDIDATE_WINDOW = 24`）：
  - 在 `withOwnerTransaction` 中设置 `SET LOCAL hnsw.iterative_scan = relaxed_order`（PG `pgvector` ≥ 0.8.0 支持，避免高选择率 `owner_id` 过滤导致 HNSW 召回不足；若版本 < 0.8.0 则在探测到后降级为加大 `hnsw.ef_search = 80`）。
  - `JOIN r3_memories m` + `r3_memory_revisions r` 实时过滤 `m.owner_id = $1 AND m.status = 'active' AND m.current_revision = e.revision AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())`，再过滤 `(1 - (e.embedding <=> $queryVec::vector)) >= $minSimilarity`，按 `e.embedding <=> $queryVec::vector ASC LIMIT 24`，随后逐条执行 `validateReadSource`。
- **Account Store 向量路**（候选上限 `24`）：
  - 实时过滤 `m.owner_id = $1 AND NOT m.forgotten AND m.current_revision = e.revision AND ($disclosureScope IS NULL OR r.disclosure_scope = $disclosureScope)` 及有效 `chat_epoch` / `office_epoch` + `eligibleLocalEvidence`，并过滤 `(1 - (e.embedding <=> $queryVec::vector)) >= $minSimilarity`。

#### 3. 排序与 RRF 融合合同

| 梯队 | 触发条件 | 融合得分计算 | 目的 |
| --- | --- | --- | --- |
| `rankTier = 0` | 词法通道命中复合编号（`exact_id`，`idHits > 0`） | 沿用 `1000 * idHits + lexicalScore` | 保证精确编号永远排在泛语义前面，杜绝 `XQ-4792` 被 `XQ-4793` 超车 |
| `rankTier = 1` | 词法普通命中（`literal`）或过阈值的向量命中（`semantic`） | `rrfScore = wLex / (k + rankLex) + wVec / (k + rankVec)`（起步参数：`k = 60`、`wLex = 1.0`、`wVec = 1.0`，未出现在某一路则该项为 `0`；双路同时命中天然叠加排最前） | 统一不可直接相加的词法分与余弦距离，双路共识优先，单路高质量互补 |
| `rankTier = 2` | 近期兜底背景（`recent_context`） | `0`（仅放入独立 `recentBackground`，永不混入 `items`） | 保持无答案返回空集 |

**实验参数校准说明**：
- `MEMORY_EMBEDDING_MIN_SIMILARITY` 起步值设为 `0.42`（面向主流中文/多语模型余弦相似度区间），`k = 60`、`wLex = 1.0`、`wVec = 1.0` 均为实验起步值。
- 实施阶段必须在扩展后的 Benchmark（含新增 `R8_crosslang_and_zero_overlap` 与 `R9_semantic_hard_negatives`）以及真实抽样语料上做阈值扫描（0.30～0.65 步进 0.03），选出同时满足「`R4` + `R8` Recall 达标」且「`R7` + `R9` 误报率 ≤ 目标线」的甜点值固化为默认值。

#### 4. 与 `unified-recall.ts` 现有三阶段流水线集成

- **零破坏接入**：语义候选仅作为 Phase 1a 的第二路直接命中源加入 `initialDirect`（`directHit: true`，`matchKind: 'semantic'`）；
- 若同一条 `(store, id, revision)` 同时被词法路与语义路命中，合并为一条记录：保留更高 `rankTier`（`exact_id` 优先），计算双路叠加后的 `rrfScore`；
- Phase 1b 跨库权威引用回填（PG `sqlNormalized` 单一去重权威）、Phase 1c `recentBackground` 远端办公核验、Phase 2 单事务原子本地复验（含 `botScope` 的 `lockOwner → r3_memories FOR SHARE` 锁序）与 Phase 3 存活投影重建/全局重排 **全部原封不动复用**。
- **索引覆盖完整性**：当某 store 存在未完成当前 `embedding_profile` 向量化的活跃修订且在线向量路已开启时，若语义召回参与查询且存在未覆盖条目，将 `completeness` 降为 `'degraded'`（待后台索引追平后自动恢复 `'complete'`）。

#### 5. 覆盖范围（三个读取入口行为对齐）

| 入口 | Phase 2B 行为 |
| --- | --- |
| `memory.searchUnified` / `GET /api/v1/memories/search` | 两库均走「词法 + 向量 RRF 融合」，复用三阶段原子复验 |
| `account-run-memory.ts`（`freezeAccountMemoryForRun`） | 接单冻结前在**事务外**先完成一次 `query` 向量编码（超时 800ms 即降级纯词法），把向量传入接单事务内的 `memoryCandidates` 执行词法+向量混合初筛；**严禁在接单锁会话的事务内等待外部 Embedding HTTP** |
| `service.ts`（`recall_memories` 工具） | 替换旧 `semantic.ts` 的 `indexMissing` 同步阻塞逻辑，改为直接调用新的向量通道 + RRF 融合；`allowUnfiltered` 仍只在降级且零命中时生效 |

> **关键事务边界提醒**：`admit-message.ts` 接单事务持有会话 `FOR UPDATE` 锁。为严守“事务内零外部 HTTP”原则，`query` 的 `embedBatch([text], { purpose: 'query' })` **必须在开启接单 `withOwnerTransaction` 之前预计算**（失败/超时则传 `queryEmbedding: null` 静默回落纯词法），这样既给 Run 冻结用上了语义召回，又不拉长任何数据库行锁持有时间。

---

## 5. 错误、降级与回滚策略

| 故障场景 | 系统行为 | 外部可见语义 |
| --- | --- | --- |
| 未配置 `MEMORY_EMBEDDING_BASE_URL` | 不启索引 Worker，不发网络请求，纯词法运行 | 与 Phase 2A 完全一致 |
| 宿主机/容器未装 `pgvector` | 迁移 `0083` 明确报错阻止静默半残部署；部署文档与 `compose.yaml` 同步切 `pgvector/pgvector:pg16` | 启动/迁移阶段尽早暴露 |
| 远程 `/v1/embeddings` 超时（>800ms）或 429/5xx | 查询路径不重试，立即回落纯词法；连续失败触发 30s 熔断；后台索引按退避重试 | 返回词法结果 + `completeness: 'degraded'` |
| 更换 Embedding 模型 | `embedding_profile` 自动变化；旧向量不混用；新写入与后台回填逐步产出新 profile 向量 | 追平期间 `completeness: 'degraded'`，词法保底不中断 |
| 紧急回滚 | 清空 `MEMORY_EMBEDDING_BASE_URL` 环境变量并重启，即刻切回 100% 纯词法；`memory_embeddings` 为派生表可随时清空重建，不影响主表数据 | 零数据丢失、秒级回退 |

---

## 6. 取舍与替代方案

| 维度 | 推荐方案（Phase 2B） | 放弃方案 | 为什么放弃 / 重开条件 |
| --- | --- | --- | --- |
| **Embedding 供应商归属** | 平台级统一 OpenAI-compatible `/v1/embeddings` 环境变量 | 复用用户各自的 `model-providers` | 多租户自定义会导致不同账号维度不一（无法建统一固定维度 HNSW 索引）、换模型触发昂贵全量重建，且多数聊天模型供应商的 key 未必开通 embedding 端点。**代价**：需在部署隐私说明中明确平台级 Embedding 端点的数据出站边界；若未来有强合规客户要求自带 Embedding 端点，再评估按维度分表或客户自托管私有端点。 |
| **向量索引类型** | `pgvector` HNSW（`vector(1024)`，`m=16, ef_construction=64`） | IVFFlat / 继续沿用 `real[]` 顺序扫 | `real[]` 无索引且强转 `::vector` 无法扩展；IVFFlat 依赖历史数据分布建簇，小表或空库启动时建索引极易退化；HNSW 支持空库建索引与增量写入。 |
| **旧 `0032` 向量表处置** | 保留 `r3_memory_vectors` 不改旧迁移，新建 `memory_embeddings` | `ALTER TABLE r3_memory_vectors` 改列类型与维度 | 遵循仓库“禁止改已合并迁移”和“旧 512 维 sidecar 协议独立隔离”原则；统一表可一次覆盖 `note` + `account` 两库。 |
| **语义误报控制** | 余弦相似度下限阈值 + 独立编号跳过向量 + RRF | 裸 Top-K 向量返回 | 裸 Top-K 在无答案和近邻负例上会造成接近 100% 的误召回污染。 |
| **索引时机** | 事务内写 job + Worker 异步批量编码 | 查询时同步 `indexMissing` / 写入事务内同步编码 | 同步编码会把外部网络延迟直接放大成数据库持锁时间与接口 P95 抖动。 |

---

## 7. 分阶段实施与可验证验收标准

### 拆分子阶段（待你批准后按序推进）

1. **Step 2B-1（基础设施与迁移）**：`compose.yaml` / 测试环境切 `pgvector/pgvector:pg16`；新增 `0083_memory_hybrid_embeddings.sql` + `0083-checks.json`（含 RLS 校验）；实现 `platform/embedding-client.ts`（含单测与熔断测试）。
2. **Step 2B-2（异步索引 Worker）**：写入/更正/学习路径入队 `memory_embedding_jobs`；实现 `embedding-indexer.ts`（出站前复验 + 批量编码 + 落库前二次复验 + 历史回填）。
3. **Step 2B-3（双路召回与 RRF 融合）**：接入 `service.ts`、`account-recall.ts`、`admit-message.ts`（事务外预编码查询向量）与 `unified-recall.ts`；清理旧 `semantic.ts` 查询期同步阻塞逻辑。
4. **Step 2B-4（真库 Benchmark 校准与独立复审）**：在 `pgvector/pgvector:pg16` + 真实 `/v1/embeddings` 端点上跑完整 Benchmark（含新增 `R8` / `R9` 桶），校准 `MEMORY_EMBEDDING_MIN_SIMILARITY`，并由 GPT 6.3 Astra 做独立 CR。

### 合并验收门槛（全部可观测、可复现）

| 验收维度 | 目标指标 / 可观察结果 |
| --- | --- |
| **语义与跨语言净增益** | 相比 Phase 2A 纯词法基线（`R4` 40%/60%、`R8` 30%/30%），`R4_semantic_paraphrase` Strict@5 达到 **≥ 85%**、`R8_crosslang_and_zero_overlap` Strict@5 达到 **≥ 80%** |
| **精确度零退化** | `R1_exact_literal`、`R2_multiword_cn`、`R5_identifier_adversarial` Strict@5 保持 **100%**，编号串扰（`forbiddenViolations`）严格为 **0** |
| **误报与近邻对抗受控** | `R7_no_answer_negatives` 误报率保持 **≤ 16.7%**（不高于词法基线）；`R9_semantic_hard_negatives` 向量通道本身误报率 **≤ 25%** 且混合后总误报率**不高于词法基线（50%/62.5%）**、目标 `forbiddenKeys` 串扰严格受控，无答案绝不混入 `items` |
| **安全与并发零回归** | 跨租户 RLS 隔离、停止召回/遗忘/过期/降级即时拦截、单事务锁序无死锁、`private_readonly` 不漏入工具型 Run 全部保持 100% 通过 |
| **降级与延迟预算** | 未配置环境变量时所有现有单测/集成测试零改动全绿；模拟编码超时 800ms 时自动降级纯词法且不阻塞事务锁；1,000 条规模下混合检索（不含外部网络 RTT）PG 侧 P95 **≤ 35ms** |
