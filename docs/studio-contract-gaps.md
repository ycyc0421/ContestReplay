# Studio 配置契约（后端交付）

本文记录 Studio 配置、Provider、目录与稀疏矩阵契约及其背景。后端路由见 [`runner/studio-config-api.ts`](../runner/studio-config-api.ts)，共享响应结构见 [`runner/studio-contract.ts`](../runner/studio-contract.ts)。旧接口继续兼容。后续产品演进（Agent `name`、`fast`/`ultrafast` 口径、实时进度、CF 重构、QOJ/VJudge 与大规模批量接口）见 [`docs/roadmap.md`](roadmap.md)。

## 当前实施状态

当前工作区已经实现并联调：capabilities（含 `schema_endpoint: '/api/schema'` 与 `batch_chunks` / `schema_export` / `contest_bump_version` 特性标志）、只读 `GET /api/schema` 机器可读 JSON Schema 导出（支持 `all|agent|contest|batch|results|automation` 目标，含 `agent_batch_apply` / `contest_batch_import` / `chunked_plan` / `coverage_rerun`）、三格式 Agent Manifest、展示名 `name` / 速度档位 `speed_tier` / 厂商元数据、Provider（兼容旧 Connection）引用、同源 write-only Provider CRUD 与凭据轮换、CLI 本机凭据库、OJ 账号池 CRUD 与只读会话探测（`POST /api/oj-accounts/probe`）、Push Target 与脱敏投递记录、托管 Agent 保存与编辑/克隆/变体矩阵、旧版 Agent 只读迁移预览与一键预填新版草稿（`GET /api/agents/migrate-preview`）、按模型家族与判题平台分组折叠的窗口化规模目录（500+ Contest / 200+ Agent 自动启用有界 DOM 窗口化渲染）与多维筛选（Agent 右侧抽屉编辑，Contest 独立全宽双栏工作台 `/configs/contests/{new,edit}`、完整题面/附件管理以及孤儿材料扫描与一键清理 `GET /api/contests/materials?orphans=1` + `DELETE /api/contests/materials`）、稀疏 cells 矩阵与确定性自动分片调度（`POST /api/plan` 支持 >1,000 格与可选 `chunk_size`、`POST /api/batches/chunked` 与 `POST /api/coverage/rerun-plan`、批次关联 `chunk_group_id` / `chunk_index` / `chunk_total` 与 Dashboard `分片 k/N` 微标、1–8 路受控并行）、`cr coverage --emit-spec --chunk-size --out` 多分片补跑、`cr contest batch-import --if-exists bump-version` 语义幂等与原子 `data_version + 1`、Preflight Doctor、`max` 推理档位、Harness 环境变量 allowlist、原生覆盖与 Effective Config 预览、PDF 上传、本地题目表与 judge.json 生成、多 OJ（Codeforces/Gym、QOJ、VJudge、Hydro）赛事预览与 `problem_map` 映射、顶栏全局 `LiveRunCapsule` 实时状态胶囊（含真实 `StudioJob.finished_at` 完赛时间戳、30 分钟挂钟自动过期与错误 30s 退避降级）与 SSE 实时进度/增量日志/回放/6 色 Ghost Racing（含焦点曲线置顶与零时长/单样本几何保护）/多口径排名，以及 Agent/Contest 表单级 `issues[].path` 结构化错误映射。前端「连接与凭据」页路径为 `/connections`（保留 `/providers` 兼容别名），OJ Cookie 导入器支持 `cookies.txt` / cURL / JSON / 请求头多格式本地规范化并在粘贴/导入后不可逆脱敏隐藏。

仍待后续处理（详见 [`docs/roadmap.md`](roadmap.md)）：

- 真实 OJ 账号与赛事的端到端写入验收（当前自动化测试使用模拟响应验证数据与安全契约，不发起真实提交）。
- 公开静态榜单的默认展示口径与静态站发布。
- 新 Harness 所需的扩展字段类型与 native parser；当前允许的原生覆盖仍非常有限，这是有意的安全边界。

## 1. 当前问题：五层概念被混用

旧版 `agentSchema` 同时承载 Agent 身份、模型分类、API 连接、Harness 参数和部分原生配置；`loadAgent()` 又通过 `.json` / 非 `.json` 扩展名选择 legacy JSON 或 TOML 解析；`agentToml()` 将输出固定为 TOML。由此产生以下歧义：

| 层 | 应负责的内容 | 不应负责的内容 |
| --- | --- | --- |
| Agent Manifest | 稳定 ID、schema 版本、模型、厂商、连接引用、Harness 声明 | 上游密钥、Harness 最终生成规则 |
| Harness Options | 适配器公开的结构化参数，如推理档位 | 文件扩展名、其他 Harness 的字段 |
| Native Config Override | 用户提供的 Harness 原生配置覆盖及原生格式 | runner 安全边界、凭据、比赛 MCP |
| Effective Runtime Config | runner 合并 Manifest、Options、Override 和安全约束后的结果 | 用户直接任意改写 |
| Serialization | TOML、YAML、JSON 的解析与序列化 | 判断 Harness 或语义 schema |

**文件扩展名只能提示解析器，不能作为语义 schema。** Codex Manifest 也可以是 YAML；Codex 原生覆盖仍然是 TOML。Manifest 格式与 Native Config 格式是两个独立属性。

### 1.1 必须区分的版本和摘要

- `manifest.schema_version`：ContestReplay Agent 外层契约版本。
- `harness.kind` + `harness.version`：适配器及锁定的 Harness 版本。
- `native_config.format`：原生覆盖的语法格式。
- `native_config.schema`：原生工具自己的配置语义/版本（如果工具有）。
- `source_sha256`：用户原始 Manifest 文件字节。
- `profile_sha256`：规范化后的语义配置。
- `native_sha256`：原生覆盖原文。
- `effective_sha256`：最终有效配置。

- **Agent Revision 与运行协议指纹分离**：`agent_revision` 仅由实际影响运行的 Agent 有效配置（Harness、模型、Endpoint/API、`speed_tier`、`effective_sha256`、原生覆盖、Allowlist 环境变量）与容器镜像摘要计算，**不再混入** Contest 协议预设；同一 Agent 在同一批次、计划与覆盖矩阵中始终只有一个稳定 `agent_revision`。厂商标签、展示名和凭据引用不参与 `agent_revision`。运行协议指纹以独立字段 `protocol_sha256`（与 `protocol_preset`）记录在 `PlanJob`、`run.json`、`StudioJob` 与 `CoverageCell` 中，覆盖率与去重按 `(agent_revision, contest_revision, protocol_sha256)` 隔离。
- **Agent 速度档位收敛**：`speed_tier`（`standard` / `fast` / `ultrafast`）为唯一面向用户的速度设置；`GET /api/capabilities` 不再为 Codex 暴露冲突的 `service_tier` 常规表单字段，适配器自动将 `speed_tier` 推导为 Codex `service_tier`（`fast` → `fast`，`ultrafast` → `priority`，`standard` → 默认），同时完全兼容读取旧 Manifest 或显式 `harness.options.service_tier` 覆盖。

## 2. 建议的 Agent Manifest

以下仅表达结构，YAML/TOML/JSON 必须能够表达同一语义：

```yaml
kind: contestreplay.dev/agent
schema_version: 1
id: codex-gpt53-high
vendor: openai                 # 可选研究元数据，不参与 Revision
model: gpt-5.3-codex
provider: openai-production    # 本机 Provider 引用，不是秘密；connection 为 legacy alias
harness:
  kind: codex
  version: 0.170.0
  options:
    reasoning_effort: high
  native_config:
    format: toml
    content: |
      model_verbosity = "high"
```

约束：

- 不再设置或要求 `model_family_id` 作为默认比较维度；保留 legacy 输入的读取兼容即可。
- `vendor` 是模型制造方，不等于 API 连接提供方，也不决定协议。
- `harness.options` 只能包含该 Harness 在 capabilities 中声明的字段。
- `native_config.content` 是可选覆盖，不是完整有效配置。
- 可以同时支持外部原生文件引用；需要明确路径、摘要和文件大小上限。
- 解析 Manifest 时先识别 `kind` / `schema_version`，legacy 识别不能只看 `.json` 扩展名。
- 保存时保留用户选择的 Manifest 格式，不得一律调用 TOML stringify。

## 3. 能力发现契约

### `GET /api/capabilities`

前端已实现按此结构消费；404 时进入明确隔离的 legacy 兼容适配器。新后端实现后不应再让前端硬编码 Harness 字段。

```json
{
  "schema_version": 1,
  "features": {
    "agent_vendor": true,
    "agent_manifests": true,
    "connections": true,
    "native_overrides": true,
    "contest_authoring": true,
    "contest_upload": true,
    "judge_authoring": true
  },
  "manifest_formats": ["toml", "yaml", "json"],
  "harnesses": [
    {
      "id": "codex",
      "label": "Codex",
      "version": "0.170.0",
      "native_format": "toml",
      "supports_overrides": true,
      "fields": [
        {
          "id": "reasoning_effort",
          "label": "推理强度",
          "kind": "select",
          "required": false,
          "default": "default",
          "options": [
            { "value": "default", "label": "使用模型默认值" },
            { "value": "none", "label": "none" },
            { "value": "minimal", "label": "minimal" },
            { "value": "low", "label": "low" },
            { "value": "medium", "label": "medium" },
            { "value": "high", "label": "high" },
            { "value": "xhigh", "label": "xhigh" },
            { "value": "max", "label": "max" }
          ]
        }
      ]
    }
  ],
  "judge_backends": [
    { "kind": "local", "label": "本地精确答案", "supports_authoring": true },
    { "kind": "codeforces", "label": "Codeforces", "supports_authoring": false }
  ]
}
```

要求：

- `max` 只有在锁定的 Harness 实测支持后才加入 options；前端不自行猜测。
- fields 后续可以扩展 `text`、`number`、`boolean`、`string_list` 和非敏感 `env` 类型。
- 每个字段可以补充 `description`、`placeholder`、`min`、`max`、`group`。
- 能力描述必须由适配器生成，并与实际 Zod/JSON Schema 校验共享来源。
- 不支持的功能返回 `false`，前端不会伪造保存成功或静默丢弃字段。

### `GET /api/schema`

只读返回与 `cr schema export` 完全一致的机器可读 JSON Schema 与能力元数据（不含任何密钥或私有答案），支持可选 `?target=all|agent|contest|batch|results|automation` 查询参数。`schemas` 包含 `agent`、`agent_legacy`、`agent_batch_apply`、`contest`、`judge`、`contest_batch_import`、`batch`、`plan`、`chunked_plan`、`coverage_rerun`、`result`、`results`。`GET /api/capabilities` 同步暴露 `schema_endpoint: "/api/schema"` 以及 `features.batch_chunks`、`features.schema_export`、`features.contest_bump_version` 标志。

### 自动分片批次调度与覆盖率补跑

- 单份 `planSchema`（`schema_version: 2`、上限 1,000 格 / 5,000 任务）保持 100% 向后兼容；当 `cells` 超过 1,000 格、展开任务超过 5,000 个或显式传入 `chunk_size` 时，`POST /api/plan` 通过确定性分片（严格保持同格重复组位于同一分片内）返回 `{ token, jobs, chunked: true, chunk_group_id, chunk_count, total_cells, total_jobs, chunks, plan, plans }`；未触发分片时仍返回原 `{ token, jobs }` 结构。
- `POST /api/batches/chunked`（以及携带 `plans` 或分片 `token` 的 `POST /api/batches`，受同源 + `X-CR-Studio: 1` 保护）原子入队全部关联分片并按序自动推进执行；`BatchSummary` 新增可选向后兼容字段 `chunk_group_id`、`chunk_index`、`chunk_total`。
- `POST /api/coverage/rerun-plan` 支持基于 SQLite 覆盖率缺口直接生成可启动的单批或多分片计划；CLI `cr coverage --emit-spec [--chunk-size <n>] [--out <dir-or-file>]` 同步支持多分片 Spec 导出。

## 4. Agent 校验、预览和保存

### `POST /api/agents/validate`

输入 Manifest 语义对象、Manifest 格式及可选原生覆盖。返回结构化字段错误、警告及规范化结果，不能只返回拼接后的字符串错误。

### `POST /api/agents/preview`

返回：

- 规范化 Manifest
- 最终 Effective Config 文本及格式
- 被忽略/拒绝的覆盖（拒绝优先，不静默忽略）
- 脱敏后的连接信息
- 将计入 Agent Revision 的摘要

预览不得包含真实凭据。Effective Config 至少以下字段由 runner 保留：

- Model provider 和 Relay 地址
- 比赛 MCP 和工具注入
- 网络权限、审批策略、沙盒边界
- 判题数据、事件日志和运行目录
- 凭据及凭据文件路径

### `GET /api/agents/migrate-preview`

只读读取旧版环境变量模式 Agent（支持平铺旧版 TOML/YAML/JSON 与旧版 `schema_version: 1` + 外部 `config` 包装格式），在不改动磁盘、不读取环境变量值或本机密钥的前提下返回结构化迁移预览 `{ source_path, source_format, legacy_fields, suggested_manifest, suggested_toml, suggested_path, warnings, can_auto_migrate }`。前端可在旧版 Agent 抽屉中查看差异并一键「以此草稿新建新版 Agent」（进入标准新建表单由用户确认 Provider 后显式保存，绝不静默覆盖原文件）。

### `POST /api/agents`

创建 Agent Manifest。输入包含 `document` 和可选的 `format`、`file`、`native_config`。省略后两者时，后端以默认格式保存到 `agents/<id>.toml`，Studio 主流程不要求用户选择格式或路径。返回保存路径、格式、解析后的元数据和 Revision。若本机尚无对应镜像，保存和预览仍可进行，但不会伪造 Revision：返回警告，待生成计划时锁定。

要求：

- 文件名扩展由用户选择的格式决定；YAML 同时接受 `.yaml` / `.yml`。
- 解析与序列化由格式适配器负责，不允许在 UI 或 save handler 中写死 TOML。
- 输出冲突、非法路径和不安全覆盖返回结构化错误。
- 旧 `api_key_env` / `base_url` Manifest 仍可读取；迁移必须显式，不静默改写用户文件。

## 5. Provider 与本机凭据库

旧版 `base_url`、`api_key_env` 和 `<KEY>_BASE_URL` 是 runner 环境契约，不适合作为每个 Agent 的编辑模型。Provider 表示可复用的 API 接入配置；模型 Vendor 与 API Provider 可以不同：

```yaml
id: openai-production
label: OpenAI 生产环境
protocol: responses
base_url: https://api.openai.com/v1
credential_ref: cred_01J...
approved_origin: https://api.openai.com
```

| 路由 | 请求 JSON | 成功响应 |
| --- | --- | --- |
| `GET /api/providers` | — | `200`，`{ providers: Provider[] }` |
| `GET /api/providers/:id` | — | `200`，`Provider` |
| `POST /api/providers` | `{ id?, label, protocol, base_url, secret, supports_fast?, supports_ultrafast? }` | `201`，`Provider` |
| `PATCH` / `PUT /api/providers/:id` | `{ label?, protocol?, base_url?, supports_fast?, supports_ultrafast? }` | `200`，`Provider` |
| `POST /api/providers/:id/rotate` | `{ secret }` | `200`，`Provider` |
| `DELETE /api/providers/:id` | — | `200`，`{ deleted: true }` |

`Provider` 包含上例元数据及 `backend: 'secret-service' | 'file'`、`credential_available: boolean`、可选 `supports_fast?: boolean` 与 `supports_ultrafast?: boolean`。`credential_available` 表示凭据可在本机读取，不表示上游已验证。`protocol` 支持 `passthrough`、`responses`、`chat-completions` 与 `anthropic-messages`（新建缺省为 `passthrough`；当前 Codex / 内置 Responses Harness 运行时要求 `responses` 或 `passthrough`）。写操作要求同源且携带 `X-CR-Studio: 1`。跨 origin 修改、引用中删除返回 `409`。同 origin 路径修改会使旧计划失效；标签和密钥轮换不会。

旧 `/api/connections` 的 GET、PATCH、DELETE 保持原响应结构。`cr provider add/rotate` 和旧 `cr connection add/rotate` 均可通过 `--secret-stdin` 管理同一凭据库。模型 API Provider 不提供上游连接测试接口（仅 OJ 账号提供下述只读会话探测接口 `POST /api/oj-accounts/probe`）。

安全约束：

- 秘密只能写入，任何 GET、预览、日志和错误响应均不得回显。
- 优先 OS 凭据库；后备存储必须明确权限和位置，不能放入 `runs/` 或公开构建产物。
- Relay 在沙盒外读取秘密；沙盒内仍只看到本地 Relay。
- 凭据引用和标签不参与 Agent Revision；Base URL 和协议是否参与由有效运行语义决定。
- 自定义 origin 的授权与连接绑定，不再要求用户理解 `*_BASE_URL` 环境变量。
- Studio 可在同源的只写接口录入或轮换凭据。浏览器只能读元数据与可用状态，不能读回密钥。

### 5.1 OJ 账号池与只读会话探测

Studio 在 `/connections?tab=oj`（兼容 `/providers?tab=oj`）提供与 Provider 同等级的 write-only OJ 账号管理，并在登记前支持只读会话验证：

| 路由 | 请求 JSON | 成功响应 |
| --- | --- | --- |
| `GET /api/oj-accounts` | — | `200`，`{ accounts: OjAccount[] }` |
| `POST /api/oj-accounts` | `transport: 'cookie'` 传 `{ id?, label, platform, handle, pool?, base_url?, transport, secret }`；`transport: 'submitter'` 传 `executable_path` | `201`，`OjAccount` |
| `PATCH /api/oj-accounts/:id` | `{ label?, handle?, pool?, base_url?, executable_path? }` | `200`，`OjAccount` |
| `POST /api/oj-accounts/:id/rotate` | `{ secret }` | `200`，`OjAccount` |
| `DELETE /api/oj-accounts/:id` | — | `200`，`{ deleted: true }`（引用中返回 `409`） |
| `POST /api/oj-accounts/probe` | `{ platform, base_url?, secret }` | `200`，`{ ok, authenticated, origin, detected_handle?, message }` |

安全与边界约束：

- **统一凭据校验**：`/api/oj-accounts`、`/api/oj-accounts/:id/rotate` 与 `/api/oj-accounts/probe` 共用 `cookieSecretSchema`，在 `trim()` **之前**强制校验全部字符为可见 ASCII（`[\x20-\x7e]`，拒绝 `\r` / `\n` / `\0`、其他控制字符与非 ASCII 字符，如 `\u00A0`），非法输入直接返回 `400`。
- **只读探测、不落盘、不回显**：`POST /api/oj-accounts/probe` 仅向目标站点发起单次只读 `GET`（`redirect: 'manual'`，不跟随重定向），超时 10 秒，流式读取响应体设硬上限（VJudge 32 KiB，其余平台 512 KiB，超限立即取消流）。探测不写入凭据库；`detected_handle`、`origin`、`message` 均经过 Cookie 值（含带引号及短值）脱敏过滤，上游异常折叠为固定文案 `400`，绝不回显 Cookie。
- **前端多格式导入与不可逆隐藏**：`CookieImporter` 在浏览器本地解析 `cookies.txt`（Netscape）、cURL、JSON 与单行 Cookie 请求头，执行 RFC 6265 单向域匹配、HTTP 目标过滤 `Secure`、过期过滤与 cURL fail-closed 来源校验；粘贴或文件导入后立即封存为脱敏摘要卡片且不提供明文回看。

## 6. Harness 原生覆盖与环境变量

- 原生覆盖采用合并 patch，并经过适配器校验；不能让用户覆盖 runner 保留字段。当前 Codex 放行 TOML 的 `model_verbosity`，外部覆盖文件须提供 `path` 和 `sha256`，相对于 Manifest 解析（上限 64 KB）。
- 最终配置由服务端生成，前端只展示只读预览。
- 当前 Codex 已在隔离容器内自动执行，不再暴露含义模糊的 YOLO 开关。
- `harness.env` 采用适配器声明的 allowlist。当前 Codex 只允许 `LANG` / `LC_ALL`，值限 `C`、`C.UTF-8` 或 `POSIX`。
- 禁止覆盖 `HOME`、`CODEX_HOME`、`PATH`、`NODE_OPTIONS`、`LD_*`、Proxy、Relay、API Key 和判题内部变量。
- 环境变量注入由 supervisor 明确执行并计入有效配置摘要，不能借原生 TOML 绕过。

## 7. Contest 上传与判题制作

### `POST /api/contests/materials`

前端以 `multipart/form-data` 上传 `file`、`contest_id`、`kind`（`entrypoint` / `attachment`）。返回 `{ path, name, size, sha256, kind }`；`path` 是保存 Contest 时使用的受管理引用，不是下载地址。

要求：

- 流式处理，不使用当前 64KB JSON body。
- PDF 上限沿用 40MB；附件单文件 16MB、合计 32MB。
- 校验 PDF header、常规文件、扩展名、重复名称和路径穿越。
- 私有材料不能通过 Studio 静态资源路径公开。
- 默认存入受管理目录；不覆盖已有文件，冲突需要显式操作。

### `GET /api/contests/materials?orphans=1` 与 `DELETE /api/contests/materials`

- `GET /api/contests/materials?orphans=1`：只读复用 `verifyManagedMaterialsRoot` 与全工作区/活动批次引用扫描，返回 `{ orphans: Array<{ path, contest_id, kind, name, size_bytes, updated_at }>, count, total_bytes }`；遇到损坏清单或异常批次时 fail-closed 返回 `409` 且不改动磁盘。
- `DELETE /api/contests/materials`：支持按单个 `path` 删除未引用受管理材料，或传 `{ cleanup_orphans: true }` 批量清理全部孤儿材料并返回 `{ deleted, count }`。Studio 在配置库 Contests 工具栏提供「材料清理」对话框完成扫描、确认与一键清理。

### `POST /api/contests`

支持上传后的 Manifest 创建，包括：

- 基本信息、来源、授权、数据版本
- 主 PDF 与附件
- `rules.time_limit_ms`、`rules.max_submissions`
- Judge backend 与题目表

请求为 `{ file?, document, judge? }`：省略 `file` 时后端默认托管保存到 `contests/<contest_id>/contest.json`（避免根目录 `contest.json` 碰撞）；显式传入 `file` 或编辑已有 Contest 时保留原路径兼容，输出目录须已存在且位于 Studio 启动目录内。`document.judge = { kind: "local", problems: [...] }` 时同时生成：

- `contest.json` 的 `problems` 和 `judge.kind = local`
- 不可变本地判题表 `<stem>.judge.<hash>.json` 的 `problems[].accepted_answers`

两边题号、分值和总分必须一致。当前评分语义为去除提交答案首尾空白后，与任一 accepted answer 精确匹配。

远端 OJ（Codeforces / QOJ / VJudge / Hydro）使用 `contest.json` 中的远端判题配置，**不生成 `judge.json`**，并统一采用以下规范化契约（100% 向后兼容旧字段）：

- **一体化题目表**：`problems[]` 每项支持可选 `remote_id?: string` 与 `points_verified?: boolean`；有效远端题号按 `problem.remote_id ?? judge.problem_map?.[problem.id] ?? problem.id` 解析，两者同时存在且冲突时拒绝；`points_verified` 自动推导并同步 Codeforces `points_known`（与显式 `judge.points_known` 冲突时拒绝）。迁移 `judge.problem_map` 到 `problems[].remote_id` 保持 `contest_revision` 不变。
- **远端认证 tagged union**：远端 `judge` 支持规范化 `auth`: `{ mode: 'account', account_id } | { mode: 'pool', pool } | { mode: 'env', handle? }`，同时 100% 兼容旧平铺 `account_id` / `pool` / `handle`（拒绝矛盾混用）。所有 Judge 适配器、Preflight、OJ 账号删除守卫与 `GET /api/contests/item` 共用同一规范化解析器，并在详情响应中返回归一化 `auth` 与 `points_known`。
- **逻辑 ID 与路径双支持**：`/api/agents/item` 与 `/api/contests/item`（`GET` / `PUT` / `DELETE`）在保持 `path` 100% 兼容的同时支持按逻辑 `id` 解析（不存在返回 `404`，重复 ID 返回 `409`）。

新判题类型必须先定义版本化评分契约；不能接受任意宿主脚本路径并直接执行。

## 8. 兼容与迁移

前端保留一个 legacy adapter，只用于当前接口：

- `/api/config/agent`
- `/api/config/contest`
- `/api/config/codeforces`

兼容层可以知道旧后端只接受 TOML 和现有 Harness 字段，但这些知识不能泄漏到通用表单组件。新后端实现 capabilities 后：

- 新功能按 feature flag 启用。
- 未启用功能显示明确说明，不静默丢弃用户输入。
- 旧 Manifest 继续可读；是否升级由用户显式确认。CLI 使用 `cr agent init --provider <id>` 创建新版 Manifest，未指定 Provider 时保留旧版 TOML 行为；`--connection` 和 `cr connection` 继续作为兼容别名。
- 新导出的结果清单使用 `schema_version: 2`，可选的 `model.vendor` 支持 `cr results rank --vendor`；合并与排名继续读取旧版 v1，`--family` 只用于旧分类。旧计划需重新生成；历史批次仍可读取。

## 9. 配置目录、展示快照、统一分数口径与稀疏矩阵

- `GET /api/catalog/agents`、`GET /api/catalog/contests` 返回可用于选择器的元数据、有效性和 Provider 就绪状态，不返回答案、秘密或私有材料内容。`catalog/agents` 明确区分 `provider_mode: 'provider' | 'legacy_env'`：未绑定 Provider 的遗留 `api_key_env` Agent 不会误报 `provider_available: true`（报告 `provider_available: false`，并单独以 `credential_ready` 反映本机凭据可用性）。
- `POST /api/matrix` 对所选轴执行轻量兼容校验，不检查镜像、不调用模型上游。
- Batch Spec v2 使用 `cells: [{ agent, contest, repeats? }]` 表达稀疏组合；v1 的 `agents × contests` 继续表达完整笛卡尔积。
- cells 不得重复，最多 1000 个（展开后上限 5000 个任务）；只校验实际选中的组合，未被选中的不兼容格不阻断计划。
- **展示元数据快照、真实完赛时间与完赛摘要**：`PlanJob`、`POST /api/plan`、`StudioJob` 与 `CoverageCell` 携带人类可读的 `contest_title`（缺省回退 `contest_id`）和 `agent_name`；`StudioJob` 持久化并在终态返回真实 ISO-8601 `finished_at`（兼容历史缺失字段的批次文件，并优先回读 `run.json` 中的 `finished_at`）；`GET /api/batches` 为已完赛任务附带 `final_summary`（`solved_count`、`total_problems`、`raw_score`、`raw_max_score`、`scoring_mode`、`mode_primary`、`elapsed_ms`、`duration_ms`）。
- **Standings 与 Coverage 统一分数契约**：`results.ts`（`ScoredResult`）、`progress.ts`（`RunProgress` / `FinalRunSummary`）、`/api/coverage` 与 `sqlite-index.ts`（`CoverageCell`）统一暴露 `solved_count`、`total_problems`、`raw_score`、`raw_max_score`、`scoring_mode` 与 `mode_primary`，消除 ICPC 等模式下不同视图的口径分裂。

## 10. 后端验收清单

- 同一 Codex Agent 分别以 JSON/YAML/TOML Manifest 表达时，规范化语义与 Revision 一致。
- 扩展名与内容不符时返回明确错误，不静默换 parser。
- `max` 仅在支持它的 Harness 版本中出现且能实际运行。
- 非法原生覆盖无法改 Relay、MCP、网络、凭据和沙盒边界。
- Effective Config 不含秘密，原生覆盖改变会改变 Revision。
- 厂商和凭据引用改变不改变 Revision。
- PDF/附件上传不可穿越路径、覆盖文件或通过静态路由读取。
- 本地题目表生成的 Contest/Judge 完全一致，重复导入可预测。
- Codeforces 不生成 judge.json。
- 新旧 Manifest、CLI 和 Studio 均有契约测试。
