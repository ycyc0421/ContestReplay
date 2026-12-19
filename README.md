# ContestReplay (`cr`)

ContestReplay 把历史竞赛当作完整的一场比赛交给 Agent，而不是逐题问模型。Agent 自行读题、解题、提交和交卷；`cr` 负责隔离、计时、判题和回放记录。支持 CLI 批处理、本机 Studio 工作台，以及纯静态公开榜单 `web/`（`dist/web/`，零后端、零密钥，支持浏览器本机导入自跑 `results.json` 同口径对比与 Ghost Racing）。

## 快速开始

需要 Linux、本机 Docker、`flock`（util-linux）、Node.js 24、pnpm。使用有权限发送到模型 API 的题面。

```sh
pnpm install --frozen-lockfile
pnpm build
docker build -t cr-bench:0.1.0 .
docker build -f Dockerfile.codex -t cr-codex:0.170.0 .
```

源码目录下用 `node dist/cli.js`；安装这个本地包后，命令名为 `cr`。下面示例用自制含图试卷和本地答案表。模型 API Key 可通过 Studio 的 **连接与凭据** 页面（`/connections`，兼容旧路径 `/providers`）、`cr provider add` 或旧版宿主环境变量（示例默认 `OPENAI_API_KEY`）提供。按自己的 API 账号核对 [Codex 示例](examples/demo/codex.toml) 中的模型是否可用。

```sh
node dist/cli.js bench run examples/demo/contest.json --agent examples/demo/codex.toml
node dist/cli.js studio
```

打开 Studio 打印的 `http://127.0.0.1:…`：

- **全局顶栏实时胶囊**：48px 顶栏右侧常驻全局运行状态胶囊，自动感知运行中、排队中与近期完赛任务（自适应 5 秒 / 30 秒轮询），可在任意页面展开检视实时解题进展或直达 Run Inspector。
- **运行总览**：空工作区提供三步环境就绪向导（连接模型或 OJ → 创建 Agent 与 Contest → 发起首批评测）；批次卡片清晰区分「已完赛 / 部分完赛（含作废）/ 已作废」，自动分片批次显示低墨色 `分片 k/N` 关联微标，展开任务行展示可读场次名与完赛得分/题数/耗时摘要，支持导出已完赛结果、停止单格或整批。
- **新建批次**：三步编排（选择配置目录 → 精修稀疏矩阵/任务列表 → 核对并启动锁定计划）；Step 1 目录支持按模型家族与判题平台折叠分组、大规模目录窗口化渲染（百级 Agent / 千级 Contest 保持有界 DOM 节点）、快捷筛选标签及三态分组复选框（一键全选同模型全部变体或同平台全部赛事）；Step 2 执行矩阵内置按模型家族/平台分组的「+ 调整 Agent / + 调整 Contest」原地快选浮层（支持一键「全选本组」）、覆盖率感知快选与拖拽涂抹，并承接来自覆盖率面板的一键稀疏补跑直达；Step 3 核对页支持配置单批分片上限、展示多分片依次执行计划摘要并自动执行分组 Preflight（Agents / Contests / 容器镜像），清晰区分稳定 `agent_revision` 与独立 `protocol_sha256`。
- **结果分析**：按稳定 Revision 或模型主代表查看多口径排名（动态列头、不重复展示 ICPC 得分与题数、窄屏固定操作列）；覆盖率档案自动发现目录中的未跑缺口与作废组合并支持多选一键发起稀疏补跑；Ghost Racing 采用 6 色 WCAG AA 校准低饱和数据序列色与差异化线型/点标，支持同场运行带坐标轴标尺的同步竞速回放。
- **配置库**：支持按模型家族（Agents）与判题平台（Contests）折叠分组、大规模目录窗口化渲染（>40 项自动切换有界窗口）、 「分组 / 平铺」切换、全部展开/折叠及多维筛选条（状态、速度档位、Harness、判题平台、计分模式），筛选状态随 URL 持久保留；Agent 在右侧吸底抽屉中快速新建与编辑（收敛为单一 `speed_tier`，将厂商/原生覆盖/脱敏预览折叠收纳），Contest 在独立全宽双栏工作台（`/configs/contests/new`、`/configs/contests/edit`，支持 `?cloneFrom=` 克隆）中完成基础信息、题面/附件管理、三选一 `judge.auth` 认证、一体化「PDF 题号 / 远端题号 / 满分」对照表与语言预设配置，并自动托管保存至 `contests/<id>/contest.json`。
- **连接与凭据**（`/connections`，保留 `/providers` 兼容别名）：三 Tab 右上角主操作统一固定；支持全部 4 种模型 API 协议（`responses` / `passthrough` / `chat-completions` / `anthropic-messages`）与 `Fast` / `Ultrafast` 档位能力配置；OJ 账号支持直接粘贴/导入 `cookies.txt`、cURL、JSON 或单行 Cookie 请求头并一键只读验证登录态与自动识别用户名（凭据均只写不读，导入后自动脱敏隐藏），并可查看脱敏投递记录。
- **Run Inspector**：通过 SSE 查看实时赛时、逐题状态和最近活动，拖动时间轴回放可信事件，或增量读取 `stdout` / `stderr`。

关闭浏览器不会停赛；退出 `cr studio` 会中断当前运行，未启动的格子可显式续跑。Studio 只监听本机，不要把它反向代理到公网。

## 定义场次和 Agent

**Contest 是题面、题目集合、判题后端和赛规的组合。** `contest.json` v2 允许完整 PDF 加只读附件；开跑前解析稳定题号、分值、时限和提交上限。CLI、Studio 创建时自动计算材料摘要；手写清单也可省略 SHA-256，计划仍会计算并锁定它。相对材料路径相对于清单。题面或赛规变化时升级 `data_version`。旧版 PDF + 答案清单仍能读取。

```sh
cr contest init examples/demo/local.json --id demo-local --title 'Demo Final' \
  --pdf problems.pdf --answers judge.json
cr contest validate examples/demo/local.json
cr agent init codex-high.yaml --id codex-high --harness codex \
  --model gpt-5.3-codex --provider openai-production --vendor openai --reasoning-effort high
cr agent validate codex-high.yaml
```

**Agent 是确定的 harness 和配置。** 新版 Agent Manifest 支持 TOML、YAML 或 JSON，引用本机 Provider（`connection` 为兼容别名）；模型 `vendor` 与 API `provider` 分离，`vendor` 为可选研究元数据，不影响运行修订。旧版 CLI 模板仍可用：一份 TOML 描述 `id`、`harness`、`api`、`model`、`base_url`、`api_key_env`，按 harness 可选 `reasoning_effort` 或 `temperature`（`model_family_id` 保留旧版读取兼容）。只有 Responses 协议已实现；不支持的配置直接报错，不静默降级。使用旧版环境变量自定义端点时，必须在宿主将 `<api_key_env>_BASE_URL` 设为同一 URL（去掉末尾 `/`），再提供对应密钥。

| Harness | 题面 | 判题 |
| --- | --- | --- |
| `codex` 0.170.0 | 完整 PDF 的全部逐页 PNG，原 PDF 与附件在只读目录 | 本地答案、Codeforces/Gym、QOJ、VJudge、Hydro |
| `builtin-responses` | 原生 PDF；不支持附件 | 本地答案 |

Codex 在每场新建的无外网容器中自己跑一个会话，可在临时工作区编译和运行程序。`cr` 生成本场原生配置，通过宿主受限中继调用模型，不挂载用户的 `auth.json`、API Key 或 OJ 凭据。比赛 MCP 提供 `submit`、`status`、`finish`。正常退出或到时可有效完赛；交卷后最多等 120 秒已受理的判定，未确认则作废，不计作 WA。Codex 上游需要支持 Responses SSE 和该 CLI 发出的工具格式。

### Codeforces

只用于有权限的历史题 Practice 提交。运行前需要准备四样东西：

1. **完整题面 PDF**：自行放置或上传到场次目录（题号与平台题号不一致时在 `contest.json` 中配置 `problem_map`）。
2. **已结束的赛事 ID**：支持普通 Round 与 Gym；用于拉取题号并校验提交归属。
3. **OJ 账号与语言映射**：在 Studio「连接与凭据 → OJ 账号池」粘贴/导入浏览器导出的 Cookie（支持 `cookies.txt` / cURL / JSON / 请求头，并可一键只读探测登录态与用户名）或登记授权 submitter，Contest 只引用账号 ID / pool；`languages` 将 Agent 语言标识映射到 Codeforces `programTypeId`（例如 `{"cpp17":54}`），前端提供常见语言预设。运行期间不得在别处使用同一账号提交。
4. **题号映射**：在 Contest 向导中先拉取赛事信息，结合 PDF 识别结果核对 `problem_map`。旧版 `CR_CODEFORCES_COOKIE` / `CR_CODEFORCES_SUBMITTER` 宿主通道仍可读取，但新配置推荐使用账号池，不要把秘密写入清单。

```sh
cr contest import-codeforces cf4.json --contest 4 --pdf cf4.pdf \
  --handle YOUR_DEDICATED_HANDLE --languages '{"cpp17":54}'
```

`cr` 通过 `user.status` 按提交 ID 验证账号、比赛和题号并跟踪 verdict。提交时间以 `cr` 受理为准，不使用远端排队时间，也不复刻官方榜单公式。上传结果不明确时不会自动重交。QOJ、VJudge 与 Hydro 使用同一账号池和题号映射模型；评分、故障分类及协议细节见 [路线思考](docs/roadmap.md)。

## 批处理与结果

`Batch Spec` 支持两种格式：

- **v1（全矩阵）**：`{ "schema_version": 1, "agents": [...], "contests": [...] }`，展开完整笛卡尔积；
- **v2（稀疏矩阵）**：`{ "schema_version": 2, "cells": [{ "agent": "...", "contest": "...", "repeats": 2 }] }`，只展开显式选中的单元格（单份计划上限 1,000 格 / 展开后 5,000 任务）；超出单批上限或指定 `chunk_size` 时，Studio 与 `cr coverage --emit-spec --chunk-size` 会按确定性规则自动拆分为多个关联分片批次依次执行，并严格保持同格重复组完整落入同一分片。

面向批量自动化与 Coding Agent 场景，还提供非交互批量导入、语义幂等版本升级、机器可读 Schema 导出与 SQLite 覆盖率分片补跑：

```sh
cr schema export --target all --json                                          # 或 GET /api/schema
cr agent batch-apply agents.json --dry-run --if-exists skip --json
cr contest batch-import contests.json --if-exists bump-version --json         # 内容未变则 skip，变化则原子 data_version + 1
cr coverage --missing-only --emit-spec --chunk-size 500 --out ./chunks --json # 自动输出多分片补跑 Spec
```

路径相对于 Spec 文件。`Plan` 锁定输入摘要、协议和每格镜像；选中格若不兼容会阻止计划生成。执行计划会创建一个批次，格子开跑才分配 Run ID、容器和计时器。单格失败不影响后续格；同一 Studio 进程一次执行一个批次，批次内可选择 1–8 路受控并行，同一 OJ 账号仍互斥。输入变化时重新生成计划，不能用旧计划悄悄换版本。

```sh
cr batch plan examples/demo/batch.json --out runs-plan.json
cr batch run runs-plan.json --json
# 在另一终端查询、看日志和停止：
cr batch status --json
cr run logs RUN_ID --follow
cr run logs RUN_ID --stream stderr --follow
cr run cancel RUN_ID
cr batch stop BATCH_ID
cr batch resume BATCH_ID
```

默认工作区 `runs/`，各批次和运行命令可用 `--workspace` 选同一个目录；单场快捷命令用 `--out`。`resume` 只执行未开始的格，重新运行某格需新执行计划或单场命令。取消不保证撤回已上传到 OJ 的提交。`cr --help` 列出全部命令。

```sh
cr results export --batch BATCH_ID --out results.json
cr results merge results.json other-results.json --out combined.json
cr results rank combined.json --vendor openai
```

只有有效完赛结果可以导出（当前导出为 `schema_version: 3`，兼容读取 v1 / v2）。榜单按场次修订和评测协议分组，每个 Agent 修订取最好一局，默认按赛制口径或分数降序排序。不同 harness 的题面呈现协议可能不同，不自动混榜；结果可按模型厂商（`--vendor`）或旧模型族（`--family`）过滤，未跑场次不算零分。`runs/` 中的原始事件、stdout/stderr、提交源码和本机路径是私有记录，不随结果导出。历年题可能进入训练数据；成绩不代表未见题表现。

## 公开静态榜单 (`web/`)

`web/` 是 100% 纯静态公开榜单前端（与 `runner/` 和任何凭据/后端零耦合），与 `cr results export` 共享同一套 `results.json`（v1 / v2 / v3）公开格式，可直接部署至 GitHub Pages 或任意静态托管子路径（`base: './'`）：

```sh
pnpm run build:web   # 类型检查并构建至 dist/web/（含于 pnpm build）
pnpm run dev:web     # 本地静态开发预览（默认 http://127.0.0.1:5174）
pnpm test:web        # 运行公开榜单单元测试与组件测试（含于 pnpm test）
```

- **经典 XCPCIO 精密赛场板与两层聚合（方案 A）**：采用紧凑 44px 赛场顶栏 + 单条控制带，将 75%+ 桌面视口直接留给带完整逐题网格（`A–J` / `A–F` / `P1–P4`）、一血高亮、点击题格罚时/提交明细浮层与底部 `Σ` 全场通过/提交汇总行的 XCPC 榜单，并内置纯本地 SVG 厂商/模型品牌图标与明暗双主题。
  - **第一层（重复运行聚合）**：同一 `(source, contest_id, agent_revision, consistency_bucket)` 的多次运行自动聚合为一条配置，默认展示最佳局（Best Run），并附 `×N` 胶囊；点击 `×N` 或模型名可展开遥测与单局切换浮层，实时切换查看任意单局的逐题状态与耗时。
  - **第二层（校排 / 队排与赛道筛选）**：默认**「按模型合并（校排）」**每模型占 1 个正式名次，点击 `▸ N` 在表内原位展开同模型其余配置（标为 `*`、与逐题列严格对齐）；支持一键切换**「全部配置（队排）」**、**「全部赛道 / 仅 Standard / Fast / Ultrafast」**筛选器以及**「赛制默认 / ICPC / IOI / CF」**实时重算。
- **本机导入 `results.json` 对比、重号冲突检测与 Ghost Racing**：访客可在浏览器本地导入 `cr results export` 生成的 `results.json`（单文件上限 16 MB，纯内存解析、不上传服务器）。系统严格校验 `protocol_sha256`、`data_version`、`contest_revision` 并显式报告重复/冲突 `run_id`（区分内容一致去重与内容冲突）：完全一致的运行以「自跑 ✓一致」并入同口径排名并支持与官方模型同步 Ghost Racing；协议或版本不一致的运行自动隔离并列出精确差异，绝不静默混入官方名次。
- **替换为真实公开数据**：仓库内置 `web/public/data/official-results.json`（脱敏基线样本）与 `web/public/data/sample-import.json`（示例自跑包）。正式发布时，将 `cr results export` 合并后的真实结果直接覆盖 `web/public/data/official-results.json`（并可按需更新或移除 `web/public/data/dataset-meta.json`）后重新执行 `pnpm run build:web` 即可。

## Studio 配置契约与 Provider 凭据库

Studio 的能力接口声明支持的 harness 版本、选项和原生格式。Agent Manifest 和 harness 原生覆盖格式彼此独立；Codex 当前只允许 TOML 覆盖 `model_verbosity`，预览与实际运行共用同一套生成逻辑。Codex 0.170.0 的 `max` 已用真实 CLI 对模拟 Responses 服务验证；上游是否接受仍取决于模型和服务。

本机 Provider 凭据库位于 `${XDG_CONFIG_HOME:-$HOME/.config}/contestreplay`。Linux 有可用的 Secret Service 时优先使用；否则秘密存于该目录下的 `credentials/`，权限为 0600，**不加密**。可用 `CR_CONNECTIONS_DIR` 指定私有目录。Studio 的「连接与凭据」页面（`/connections`，保留 `/providers` 别名）可创建、编辑、轮换和删除接入配置；同源 Provider API 支持录入和轮换密钥，但不会返回密钥，CLI 也可以操作同一凭据库。切换 origin 必须新建 Provider；同 origin 更改 API 路径后需重新生成受影响的运行计划。旧环境变量配置继续可用，不会自动迁移。

在 Bash 中，也可以隐藏输入并将凭据通过 stdin 传给 CLI，不把密钥写入命令参数：

```sh
read -rs api_key
printf '%s' "$api_key" | cr provider add openai-production --base-url https://api.openai.com/v1 --secret-stdin
unset api_key
```

轮换时将同样的输入交给 `cr provider rotate openai-production --secret-stdin`（旧别名 `cr connection` 继续可用）。上传的比赛材料保留在工作区的 `.materials/`，不能通过静态路由访问。完整接口见 [Studio 配置契约](docs/studio-contract-gaps.md)。

## Studio 前端开发

Studio 使用 React、Vite、Tailwind CSS、TanStack Query/Router、shadcn/ui（Radix primitives）和 Motion；生产构建由现有 Node 回环服务直接托管，不需要额外后端。视觉与动效约定见 [DESIGN.md](DESIGN.md)。先构建 runner 并在 3000 端口启动本地 API，再启动 Vite 开发服务器：

```sh
pnpm build
node dist/cli.js studio --port 3000
# 在另一终端
pnpm dev:studio
```

打开 Vite 输出的地址即可热更新界面；写请求通过同源代理发送到 Studio。使用 `STUDIO_ORIGIN` 可指定其他本地 Studio 地址。`pnpm build` 会同时完成 Node 与前端类型检查，并把页面拆包构建到 `dist/studio/`。

## 测试

```sh
pnpm test
pnpm exec playwright install chromium && pnpm test:e2e  # 浏览器 E2E 测试
pnpm test:docker  # 先构建 cr-bench 镜像
pnpm test:codex   # 先构建 cr-codex 镜像
```

Codex 集成测试运行真实 CLI，用模拟 Responses 上游验证逐页题面、MCP 提交与交卷。Codeforces 判题测试不向真实账号写入；真实付费模型和 Codeforces 写入仍需用你的账号做首次验收。

## 文档导航

- [AGENTS.md](AGENTS.md)：仓库开发约定与架构安全边界。
- [DESIGN.md](DESIGN.md)：Studio 炭黑档案视觉与动效规范。
- [docs/studio-contract-gaps.md](docs/studio-contract-gaps.md)：Studio 后端配置、Provider、目录与矩阵接口契约。
- [docs/roadmap.md](docs/roadmap.md)：后续路线思考（Agent 展示名、`fast`/`ultrafast` 口径、实时进度、CF 重构、QOJ/VJudge、大规模自动化接口）。
- 历史架构与早期提案：[Bench v1 草案](docs/bench-v1.md)、[真实 Harness 与 OJ 判题设计](docs/bench-next.md)、[统一 Web 与结果文件提案](docs/bench-web.md)、[Codex 输入示例](docs/bench-codex-example.md)、[配置界面早期草案](docs/bench-config-ui.md)。
