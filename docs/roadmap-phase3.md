# ContestReplay Phase 3+ 架构演进路线图

> **主干基线**：PR #15（`def7a46`，Phase 1 `ExecutorV1` + `DockerExecutor` + VXCR M1 host transport + `results.json` v4 防混榜）、PR #16 & #17（`24bd64a` / `bb45591`，XCPCIO 精密公开榜单与双层 v4 隔离加固）、PR #18（`436892e`，Phase 2 `VexelOsExecutor` + Supervisor 租约/恢复 + COM2 连续多场验证）  
> **跨仓对齐**：VexelOS [`docs/ROADMAP_M3_PLUS.md`](https://github.com/ycyc0421/VexelOS)（M3 域内工具链 / M4 原版 Harness 与 VXCR v2 / M5 四组对照压测） · **关联 RFC**：[ContestReplay #13](https://github.com/ycyc0421/ContestReplay/issues/13)、[VexelOS #1](https://github.com/ycyc0421/VexelOS/issues/1)

---

## 一、现状盘点与当前硬边界（Phase 1–2 完成后）

完成 PR #15（Phase 1）、XCPCIO 公开榜单重写与 Phase 2 `VexelOsExecutor` 后，ContestReplay 已具备：
1. **可插拔执行契约（`ExecutorV1` 8 接口）**：`DockerExecutor`（`container_1to1`）与 `VexelOsExecutor`（`vm_1to1` / 实验性 `shared_vm_multi_domain`）共存；两级句柄 `ExecutionHandle`、规范环境指纹 `EnvironmentFingerprintV1`、`TelemetryProjectionV1`（严格区分 `ok` / `absent` / `unknown` / `unavailable_crash`，绝不用 `0` 伪装缺失）与 `SharedVmBlastRadiusCoordinator`。
2. **薄 Supervisor 与崩溃恢复**：`<run_id>/execution-lease.json` 原子租约落盘、工作区 `flock`、启动前 `Reconcile` 门禁、未确认回收（`cleanup_pending`）暂停新任务准入、混合后端（Docker + VexelOS 多 VM）残留任务按锁定配置恢复。
3. **跨仓 v1 线协议与真 QEMU 闭环**：COM2 VXCR v1（40B 小端帧头 + IEEE CRC32 + 0x010F 8B `FRAME_ACK` + 全局 TX 串行队列）+ `CR_BROKER_FD=3` 6 条最小消息集；真 QEMU KVM M1 离线 E2E 8/8 通过。
4. **防混榜静态榜单与规模化底座**：`results.json` v4（向后兼容 v1–v3）、默认按 `(backend, abi_profile, topology, kernel_sha)` 与协议/数据版本防混榜、XCPCIO 经典精密赛场板（口径 A 两层聚合 + 厂商图标 + 客户端 Ghost Racing）、50k 格分片调度与 SQLite 覆盖率索引。

但进入 **真实整场竞赛多 Agent 对照压测** 与 **长期生产运行** 之前，当前实现仍存在 6 道清晰边界：

| 边界领域 | Phase 2 现状 | 触发瓶颈的场景 |
| :--- | :--- | :--- |
| **VM 生命周期与宿主采样** | VM 由外部预启动并传入 `socket_path`；`vm_1to1` 缺少宿主 VMM 进程句柄与 cgroup/rusage 采样（`host_user_ms`/`host_cpu_steal_ms` 为 `unknown`），`HELLO` 无镜像测量证明 | 无法一键编排 1/2/4/8 并发独占 VM 或在 `SharedVmBlastRadiusCoordinator` 触发后自动销毁重建整台 VM |
| **VXCR v1 协议上限** | 物理承载绑定 COM2（128 KiB RX Ring），收发序号贯穿单次 broker 生命周期（宿主进程退出或主动断开 UDS 后无法从 `seq=1` 重连，必须重启 broker）；单文件上限 `524,292 - 38 - pathBytes`（~512 KiB），单次输入合计最多 16 个文件、相对路径最多 90 UTF-8 字节；`session_memory` 限 64 KiB–128 MiB（16–32,768 页）；`SESSION_QUERY` 仅支持按已知 `domain_id` 查询；`MAX_SESSIONS = 4` | 宿主进程重启/崩溃恢复无法直接重连存活中的同 boot VM（必须重连协商或重启 VM）；真实竞赛 PDF 常达 1–15 MB、附件数/路径长度易超限；分配应答丢失或租约损坏时无法枚举全域孤儿；无法压测单 VM 8 路并发 |
| **Guest Harness 与模型中继** | VexelOS 路径运行原生 `bin_path`（直连 `broker-fd-v1`），宿主模型适配仅支持 `/chat/completions`；尚无离线确定性回放模型服务器 | 无法在 VexelOS 内运行未改源码的 Codex CLI（Responses API + 流式 + 工具调用），也无法低成本复现 4 组并发压测 |
| **持久化与 Supervisor 形态** | 批次状态存在 `.batches/<id>.json`，租约存在 `<run_id>/execution-lease.json`，`WorkspaceIndex`（SQLite）仅为只读/派生索引；运行绑定在当前 CLI/Studio 进程内 | 关掉 CLI/Studio 终端可能中断长时批次；多处 JSON 状态文件在大规模恢复时存在双写一致性维护成本 |
| **Studio / Web 可观测性** | Studio 新建批次未暴露 `execution` 后端与拓扑选择；`results-page.tsx` 的 `compatibilityKey` 尚未纳入 v4 环境指纹；Run Inspector 未展示 `TelemetryProjectionV1` 内核回执面板 | 操作者只能通过手写 JSON 计划跑 VexelOS，且无法在 UI 中直观对比 Docker vs VexelOS 的域内 CPU、两级 OOM 与偷时 |
| **真实 OJ 与官方榜单数据** | CF/QOJ/VJudge/Hydro 适配器已落地但缺真实账号首轮 E2E 验收；`web/public/data/official-results.json` 仍以基线样本为主 | 公开静态榜尚未切换为真实批量跑分产出的 v4 官方数据 |

---

## 二、阶段划分与跨仓里程碑映射

ContestReplay Phase 3–5 与 VexelOS M3–M5 严格解耦开发、按契约门禁汇合：Docker 日常评测与 Studio/Web 迭代**绝不被 VexelOS 阻塞**。

```mermaid
flowchart TD
    P2["Phase 2 已完成\nVexelOsExecutor + Supervisor"] --> P3A["Phase 3-A\n托管 QEMU/KVM VM 池 + 宿主 VMM 采样"]
    P2 --> P3B["Phase 3-B\nVXCR v2 主机传输 + 大文件续传 + 孤儿枚举"]
    P2 --> P3C["Phase 3-C\nResponses 中继适配 + 确定性回放 Mock + 零网络代理桥"]
    P2 --> P3D["Phase 3-D\n事务性 SQLite 单一事实库 + 独立 Supervisor ADR (TS vs Go)"]
    P2 --> P3E["Phase 3-E\nStudio & Web v4 后端选择、防混榜与遥测可视化"]

    VM3["VexelOS M3\n动态 ELF + 域内 GCC/Python"] -.-> P3C
    VM4C["VexelOS M4-C/D\nVXCR v2 + 4-8 路流式传输"] -.-> P3B
    VM4B["VexelOS M4-B\n无密钥本地代理 + 原版 Codex CLI"] -.-> P3C

    P3A --> P4A["Phase 4-A\n四组对照压测套件 cr bench compare (1/2/4/8 并发)"]
    P3B --> P4A
    P3C --> P4A
    P3D --> P4A
    P3E --> P4B["Phase 4-B\n真实 OJ 账号验收 + v4 官方榜单发布"]
    P4A --> P4C["Phase 4-C\n混沌故障注入与生产级准入报告"]
    P4C --> P5["Phase 5+\n预热快照池 / 跨机分布式执行 / 多 Harness 生态"]
```

---

## 三、Phase 3 · 基础设施硬化与 VXCR v2 / 原版 Harness 就绪

### Phase 3-A：托管 VexelOS VM 池与宿主 VMM 资源采样（可立即独立推进）

- **范围**：新增 `runner/executor/vexelos-vm-pool.ts`（`VexelVmProvider` 接口 + 默认 `QemuKvmVmProvider`），替代当前依赖外部手动拉起 QEMU 的模式，同时保留 `socket_path` 外部接入兼容。
- **核心能力**：
  1. **镜像与工具链双盘锁定**：启动前由宿主校验 `kernel_sha`、引导 ISO `rootfs_sha` 与只读工具链盘 `toolchain_sha`（对应 VexelOS M3-C `/mnt/toolchain`），按次创建独立可写 ext4 工作盘；
  2. **自动爆炸半径回收**：接入 `SharedVmBlastRadiusCoordinator` 的 `teardownVm` 钩子——发生 VM 级协议故障、panic 或 `DESTROY_CONFIRMED` 持续失败时，通过 QMP / SIGTERM→SIGKILL 确认整机退出并回收磁盘与 UDS，**仅在取得宿主进程退出码后才清除 `cleanup_pending`**；
  3. **宿主真实 VMM 采样**：对 `vm_1to1` 采样 QEMU 进程 `rusage` / Linux cgroup v2（`cpu.stat`、`memory.peak`）与 KVM steal 统计，填实 `TelemetryProjectionV1.cpu.{host_user_ms, host_system_ms, host_cpu_steal_ms}`；`shared_vm_multi_domain` 单会话宿主 CPU 仍严格标 `unknown`（`value: null`）。
- **验收标准（DoD）**：
  - `cr batch run` 无需手工起 QEMU 即可自动拉起 `vm_1to1`（N=1/2/4）与 `shared_vm_multi_domain`（1 VM / N 域）并完整清理零孤儿进程；
  - 故障注入 QEMU `SIGKILL` 后，`SharedVmBlastRadiusCoordinator` 精准作废同 VM 会话、不影响兄弟 VM，并确认销毁后允许队列恢复派发。

### Phase 3-B：VXCR v2 主机传输层与多通道抽象（对齐 VexelOS M4-C / M4-D）

- **范围**：扩展 `runner/executor/vexelos-codec.ts` 与 `runner/executor/vexelos-transport.ts`，保留 VXCR v1 100% 向后兼容，新增能力协商升级到 VXCR v2：
  1. **传输承载解耦**：抽象 `VxCrByteStream`，支持 `isa-serial` (COM2 兜底)、`virtio-serial` 与 `virtio-vsock` / IVSHMEM 共享环，外层帧与内层 `CR_BROKER_FD=3` 逻辑零改动；
  2. **`HELLO v2` 挑战、测量验证与可重连连接代次（`conn_epoch`）**：宿主下发随机 nonce，核对 Guest 返回的启动测量证明与计划锁定的 `kernel_sha` / `rootfs_sha` / `toolchain_sha`；同时引入显式 `conn_epoch` 重连握手，支持宿主进程 `SIGKILL` 重启后向存活中的同 `boot_id` VM 安全重连并重同步序列号（根治 M1 宿主重启后无法重连同 boot COM2 broker 的边界）；要求证明的任务遇到未证明节点或重放握手立即 fail-closed 拒绝；
  3. **`SESSION_LIST` 全域孤儿对账**：在分配前持久化 `alloc_request_id`，崩溃恢复遇到丢失 `domain_id` 或损坏租约时通过 `SESSION_LIST` 按一致快照枚举同一 `boot_id` 下全部域，根治 M1 丢失域 ID 后只能人工停派的盲区；
  4. **分片流式上传与产物拉取（`INPUT_UPLOAD` / `ARTIFACT_PULL`）**：突破 524,292 B 单文件限制，支持 1–64 MB 赛题 PDF 与附件按偏移量分片传输、SHA-256 校验后原子发布、取消退还临时空间，并支持 `session_archive_stream` 拉取受控产物；
  5. **`SESSION_ALLOC` 完整配额准入与回读**：传递并校验实际生效的 `cpu_weight`、`max_procs`、`workspace_max_bytes` 与两级内存页额，拒绝部分生效；
  6. **每域独立流控窗口**：将串行队列升级为按域独立窗口 + 控制面优先带宽预留，确保 4–8 路并发大文件传输下 `SESSION_CANCEL` / `DESTROY` P95 延迟可控。
- **验收标准（DoD）**：
  - 双端 UDS 负例与真 QEMU 实测通过：传输 >2 MB 赛题 PDF、删除本地租约后靠 `SESSION_LIST` 精准找回并回收孤儿域、4/8 路并发下零串域与零丢片。

### Phase 3-C：原版 Harness 接入与确定性回放模型中继（对齐 VexelOS M4-B）

**宿主接入进度**：已提供 [录制/回放与 broker-fd-v1 接入契约](replay-model.md)。原版 CLI 与域内代理、跨后端判题和回执对账仍待联合验收。

- **范围**：
  1. **统一宿主模型中继**：将当前 Docker Codex 路径的 `responses` / `chat-completions` / `anthropic-messages` 协议中继能力复用到 `broker-fd` / VexelOS 路径，完整支持流式事件、函数工具调用、取消与精确 Token 用量核算；API Key 严禁进入 Guest；
  2. **确定性离线模型回放服务器（`runner/replay-model.ts`）**：按请求规范摘要（`sha256(model, messages, tools)`）命中预录制响应并复现可控到达延迟（`delay_ms`），分歧时立即 fail-closed 记录首个不匹配请求——支撑零成本、高可复现的 1/2/4/8 并发跨后端对照实验；
  3. **原版 Codex CLI 无密钥接入校验**：配合 VexelOS M4-B 域内回环会话代理，验证未改源码的 Codex CLI 在无 `CAP_NET`、无 raw TCP 环境下完成「读题 → 域内 GCC/Python 编译运行 → MCP 提交 → 查状态 → `finish()` 交卷」，并逐笔核对宿主账单与域内回执。
- **验收标准（DoD）**：
  - 同一确定性回放序列在 Docker Codex 与 VexelOS Codex 下跑通同一合成竞赛，权威事件序列、提交源码、判题结果与得分 100% 一致，且审计确认 Guest 内存/环境/日志零密钥泄漏。

### Phase 3-D：事务性 SQLite 单一事实库与独立 Supervisor ADR（RFC #13 §4.2）

- **现状痛点**：当前批次作业状态（`.batches/<id>.json`）、运行租约（`<run_id>/execution-lease.json`）与 `WorkspaceIndex`（SQLite）三处并存，且队列调度器随 CLI/Studio 进程同生共死。
- **演进路径（先实证、不盲目重写）**：
  1. **事务性 SQLite 单一事实库（Phase 3-D1）**：将批次、作业状态机（`queued -> preparing -> running -> settling -> terminal / cleanup_pending`）与执行租约迁入 WAL 模式事务性 SQLite，消除 `.batches/*.json` 64 MB 体积上限与多文件竞态；**透明文件契约不变**（每个 run 仍独立产出 `run.json`、`events.jsonl` 与可独立校验的 `results.json`），保留旧工作区平滑自动迁移；
  2. **独立本地 Supervisor 守护进程与 TS vs Go ADR（Phase 3-D2）**：
     - 先定义稳定的本机控制协议（Unix Domain Socket JSON-RPC/HTTP，供 CLI、Studio 与 MCP 共享），让关闭浏览器或终端不中断正在进行的比赛；
     - 用真实 8 路并发长时压测（取消延迟、内存占用、崩溃恢复、单二进制分发、与现有 `match.ts`/`results.ts` 的维护成本）形成 **实证 ADR**：仅当 Node.js TS Supervisor 出现可量化瓶颈且收益显著高于跨语言维护成本时，才分阶段迁入 Go daemon，并以 golden/differential 测试确保 0 双主状态。

### Phase 3-E：Studio & Web v4 后端体验与遥测可视化（可立即独立推进）

- **Studio 升级**：
  1. **防混榜补齐**：修复 `studio/src/features/results/results-page.tsx` 的 `compatibilityKey`，纳入 `(backend, abi_profile, topology, kernel_sha)`，与 `web/` 和 `runner/results.ts` 保持严格一致；
  2. **新建批次执行后端配置**：Step 2 / 计划面板支持选择 `Docker (container_1to1)` 或 `VexelOS (vm_1to1 / shared_vm_multi_domain)`、填写/选择托管 VM 配置与并发数，并展示锁定前的 `EnvironmentFingerprintV1` 预览；
  3. **Run Inspector 遥测面板**：基于 `TelemetryProjectionV1` 渲染可信度分层卡片（`host_measured` vs `kernel_receipt` vs `guest_reported`），可视化域内 `domain_run_ns` / `domain_ready_wait_ns`、`session_peak_pages` vs `tool_peak_pages`、`oom_scope`、`sec_denies`、`orphans_reaped` 与 `host_cpu_steal_ms`（非 `ok` 字段明确标注 `absent` / `unknown` / `unavailable_crash`，绝不画 0）；
  4. **自动化 Schema 与 MCP 同步**：扩展 `cr schema export`、`GET /api/schema`、`GET /api/capabilities` 与 `cr mcp`，暴露 `execution`（`docker` / `vexelos-vm`）、`EnvironmentFingerprintV1` 与 `results` v4 的机器可读 Schema，让外部 Coding Agent 无需手写即可校验 VexelOS 批次计划。
- **Web 公开榜单升级**：
  1. 在经典 XCPCIO 赛场板增加**执行环境筛选/切换栏**（不同 `backend`/`topology` 分轨展示，严禁默认混排）；
  2. 新增独立的「跨后端对照视图」（Cross-Backend Compare），允许对同一套题目+模型在 Docker vs VexelOS 间的完赛率、工具延迟与资源效率做并排展示。

---

## 四、Phase 4 · 跨后端对照压测、混沌验收与真实榜单上线

### Phase 4-A：四组受控对照压测套件（`cr bench compare`，对齐 VexelOS M5-A）

建立一键可复现的压测编排与报告生成器（`benchmarks/cross-backend/`），严格执行 **A / B / C / D 四组 × 1 / 2 / 4 / 8 并发 × 冷/热启动轮换**：

| 实验组 | 执行拓扑 | 对照科学目的 |
| :--- | :--- | :--- |
| **A · Linux Docker 多容器** | 宿主 Linux 上 N 个 `DockerExecutor` 容器 | 成熟容器基线 |
| **B · Linux KVM VM + Docker** | 单台 Linux KVM Guest 内 N 个 Docker 容器 | `B - A` 剥离虚拟化开销，避免把 KVM 税误算到 VexelOS 内核 |
| **C · VexelOS 独立 VM** | N 台托管 `VexelOsExecutor (vm_1to1)` | 测量独占 VM 启动延迟、内存重复开销与最小故障半径 |
| **D · VexelOS 共享 VM 多域** | 单台托管 `VexelOsExecutor (shared_vm_multi_domain)` 内 N 个域 | `D - C` 量化共享内核资源节省与爆炸半径；`D - B` 同虚拟化基线对比内核调度与隔离 |

- **固定实验控制**：宿主 CPU 亲和性（`cpuset`/`taskset`）、总 vCPU/RAM 配额、相同合成竞赛 PDF + 测试数据 + 确定性回放模型、轮换执行顺序消除热缓存偏置。
- **自动产出报告指标**：wall clock P50/P95、宿主实际 CPU & KVM steal（原始值与校正值并列，绝不把 `guest_elapsed_tsc_cycles` 当宿主 CPU）、域内 `oncpu`/`runnable_wait`、Jain's fairness index、工具调用 P50/P95、内存峰值及单域边际内存、完成率/作废率与故障影响域数。

### Phase 4-B：真实 OJ 端到端验收与官方 v4 榜单发布

1. 使用授权专用测试账号完成 **Codeforces、QOJ、VJudge、Hydro** 四平台的真实提交、异步轮询、故障归因（网络/限流/会话失效判 `void` 而非 `WA`）与凭据零泄漏端到端验收；
2. 明确区分 `dataset_kind: "official"` 与 `"fixture"`，以真实多模型、多 `effort` / `speed_tier` 批量跑分产出的 `results.json` v4 替换 `web/public/data/official-results.json` 的演示样本，配合自动校验脚本纳入发布流水线。

### Phase 4-C：安全与混沌故障注入门禁（对齐 VexelOS M5-B）

自动化混沌回归套件覆盖 5 类高危故障：Fork 炸弹 / 并发 `clone`、两级 OOM（工具子域 vs 会话根域）、符号链接逃逸与跨域信号、Supervisor 在 4 个关键点被 `SIGKILL`（分配前/上传中/交卷后/销毁前）、以及共享 VM 硬死/断链——硬红线：**零跨会话数据泄漏、零未确认回收误复用、零重复计费/误判 WA、未核实结果 100% fail-closed 为 `void` 或 `interrupted`**。

---

## 五、Phase 5+ · 长期演进方向（研究与生态）

1. **预热域快照与极速冷启动对接**（对齐 VexelOS M6+）：在 `ExecutorV1` 引入可选能力 `snapshot_template_clone`，支持针对 Python/GCC/Codex 预热模板的毫秒级会话克隆与批量并发启动；
2. **多 Harness 生态扩展**：在 `codex` 与 `builtin-responses` 之外，基于统一锁定契约与 `CR_BROKER_FD=3` / 本地无密钥代理，扩展 Claude Code、Gemini CLI、OpenCode 等主流 Coding Agent Harness 的标准化评测适配器；
3. **分布式/多机执行器（Remote Worker Executor）**：复用 `ExecutorV1` + 独立 Supervisor 协议，将大批次（数千场次 × 数十配置）横向扩展到多台带 KVM 的评测节点，集中汇总 SQLite 覆盖率与 `results.json` v4 导出；
4. **全链路确定性回放与基准数据集标准化**：结合 VexelOS M6+ 确定性事件流与 ContestReplay 宿主事件日志，提供可审计的比赛回放归档格式，支持学术论文与社区榜单的一键复现。

---

## 六、执行优先级与并行排期建议

| 批次 | 可立即并行项（不阻塞日常 Docker 评测） | 跨仓依赖门禁项（随 VexelOS M3/M4 汇合） |
| :--- | :--- | :--- |
| **近期（第 1 波）** | **Phase 3-E**（Studio v4 防混榜 + 遥测面板 + 后端选择）<br>**Phase 3-A**（托管 QEMU/KVM VM 池 + 宿主 cgroup/rusage 采样）<br>**Phase 3-C1**（确定性离线回放模型服务器 + Responses 中继复用） | — |
| **中期（第 2 波）** | **Phase 3-D1**（事务性 SQLite 单一事实库替代 `.batches/*.json`）<br>**Phase 4-B1**（CF/QOJ/VJudge/Hydro 真实账号首轮验收） | **Phase 3-B**（对齐 VexelOS M4-C/D 锁版 VXCR v2、大文件分片与 `SESSION_LIST`）<br>**Phase 3-C2**（对齐 VexelOS M3/M4-B 跑通原版 Codex CLI 域内编译交卷） |
| **规模压测（第 3 波）** | **Phase 3-D2**（独立 Supervisor 守护进程 + TS vs Go 实证 ADR）<br>**Phase 4-B2**（真实 v4 官方数据替换公开榜单样本） | **Phase 4-A & 4-C**（A/B/C/D 四组 1/2/4/8 并发对照压测 + 混沌验收与实验报告） |
