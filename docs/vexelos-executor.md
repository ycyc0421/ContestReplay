# VexelOS 执行契约与托管 VM 池

`cr batch plan` 的轴式、稀疏矩阵和分块计划支持同一个可选顶层字段 `execution`。省略时使用 Docker。以下示例使用仓库根目录相对路径，SHA 和版本需填写部署环境的实际值。

```json
{
  "schema_version": 1,
  "agents": ["examples/demo/agent.json"],
  "contests": ["examples/demo/contest.json"],
  "execution": {
    "backend": "vexelos-vm",
    "socket_path": "/run/contestreplay/cr_mux.sock",
    "topology": "vm_1to1",
    "session_memory": "128m",
    "kernel_sha": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "rootfs_sha": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "backend_version": "M1",
    "bin_path": "/usr/bin/cr_agent",
    "harness_version": "1.0.0",
    "toolchain_version": "1.0.0"
  }
}
```

计划将配置复制到各 job，锁定 rootfs 为 `image`，并将执行配置计入 Agent 修订。运行时校验修订和输入摘要。可选的 `connect_timeout_ms`、`rpc_timeout_ms`、`ack_timeout_ms` 分别默认 15000、60000、20000，取值范围 1–300000 毫秒。

## 托管 QEMU/KVM

保留示例中的其他字段，用以下 `managed` 对象替换 `socket_path`。两种来源互斥。托管模式依赖 Linux、util-linux 的 `setpriv`、`/usr/bin/qemu-system-x86_64` 和默认可用的 KVM。无 KVM 时可指定 `accel: "tcg"`。

```json
{
  "managed": {
    "kernel_path": "/srv/vexel/kernel",
    "rootfs_path": "/srv/vexel/root.img",
    "kernel_cmdline": "quiet",
    "direct_boot_broker": true,
    "accel": "kvm",
    "idle_timeout_ms": 30000,
    "shutdown_grace_ms": 2000
  },
  "workspace_exec": true
}
```

- 每次冷启动在私有临时目录复制启动文件和 raw 根盘，逐字节计算 SHA-256。启动文件必须匹配 `kernel_sha`，根盘必须匹配 `rootfs_sha`（计划的 `image` 和指纹的 `image_or_rootfs_sha`）。校验失败时禁止启动。QEMU 使用临时副本、q35、4 vCPU、512 MiB、禁用网络，COM2 接独立 UDS。
- 直启模式要求 QEMU 可加载的内核。`direct_boot_broker` 在 `kernel_cmdline` 后追加 `init=/bin/vexel_brokerd.elf`，实际参数由 M3 guest 支持决定。也可将这三个内核字段替换为 `iso_path`，此时 `kernel_sha` 锁定整个 ISO，固件默认使用 `/usr/share/OVMF/OVMF_CODE_4M.fd`。其他发行版可在 `managed.ovmf_code_path` 指定 OVMF CODE 文件的绝对路径。默认驱动等到 COM1 输出 `[vexel_brokerd] READY` 再连接 COM2，避免把固件输出当作协议帧。旧版 ISO 可指定 `com1_start_broker: true`，驱动会在 `vexel> ` 提示符后发送固定启动命令。
- `vm_1to1` 为每个 run 独立启动并在销毁时等待进程退出。共享模式按规范化后的完整配置复用单台健康 VM，容量由握手协商，满载时可取消等待。空闲超时或 `await pool.close()` 触发停机。进程退出、传输故障或域清理失败会作废同机受影响的域，整机回收后等待中或下一次请求自动冷启动。回收发 SIGTERM，宽限期后发 SIGKILL，等待退出后删除 UDS 和临时盘。Linux 父进程死亡信号兜底处理 runner 被强杀的情形，此时临时文件可能残留。重启后无法确认旧租约时仍停止派发。
- 测试可向 `new VexelVmPool(config, driver)` 传入同步启动函数。它接收 `args`、`directory`、`socketPath`、`signal`，返回直接受管的 Node ChildProcess。

## VXCR v1.1

帧版本保持 1。VexelOS M2-C（`1448367`）在 `HELLO_ACK` 中声明 16 至 32768 页及 `max_concurrent_sessions: 4`。各项数值须为正 uint32，路径长度还受 wire 中 uint16 字段限制。

| 字段 | 缺省与约束 |
| --- | --- |
| `min_session_quota_pages` / `max_session_quota_pages` | 分别默认 16 / 32768，闭区间。下限大于上限时拒绝握手。 |
| `max_concurrent_sessions` / `max_sessions` | 前者必填。后者缺省时使用前者，两者同时存在时取较小值。例如仅声明前者为 8 时共享池有 8 个槽位。 |
| `max_input_files` | 默认 16，含 `problems.pdf`。 |
| `max_input_path_bytes` | 默认 90，最大 65535，按含目录前缀的 UTF-8 字节数计算。 |
| `workspace_exec_supported` | 默认 false。 |

`execution.workspace_exec` 省略时保持旧版请求与指纹格式。显式配置会写入计划修订、SESSION_PREPARE 和环境指纹。仅当 guest 明确声明 `workspace_exec_supported: true` 才可请求开启。CLI 和 Web 分榜将缺省视为关闭，开启的结果单独排名。

## 运行边界

- 使用 `socket_path` 时 VM 由外部提供。宿主通过本地 UDS 与 vexel-brokerd 握手，核对 ABI、boot ID 和能力。M1 HELLO 缺少内核及 rootfs 证明，部署方负责校验计划里的镜像摘要和程序版本，并为专用 VM 分配独占端点。
- COM2 收发序号贯穿 broker 生命周期。同一进程对同一端点和锁定配置复用连接，描述能力、对账和连续多场评测只握手一次。空闲连接允许 Node 自然退出。调用方可在全部场次结束后调用 `VexelOsExecutor.close()`。关闭连接或退出进程后，重新从序号 1 握手前需要重启 broker。
- 外部端点默认 `vm_1to1` 使用并发 1。实验参数 `shared_vm_multi_domain` 在同一队列内按端点共用 VXCR 连接，按 domain ID 分派 FD 3、输出和回执。传输故障会影响同一连接上的所有域。DESTROY_CONFIRMED 确认域回收和剩余页数，整机生命周期由 VM 提供方负责。
- Agent 配置提供模型、参数和凭据来源。VM 内运行 `bin_path` 指定的原生 Broker FD v1 程序，以 `session.init` 开始。模型和 OJ 请求由宿主转发。当前宿主模型适配器要求服务支持 `/chat/completions`。测试注入模拟推理。
- `session_memory` 默认 `128m`，可填写字节数或使用二进制单位 `k`、`m`，页数须在 1 至 4294967295 之间，每页 4096 字节。宿主在分配域前核对父级额度和协商区间，将同一额度写入运行记录与环境指纹。例如 `256m` 需要 65536 页，v1 默认上限会拒绝，guest 声明支持且父级额度足够时才可使用。
- 宿主在握手前校验相对路径安全性和逻辑消息长度，握手后按协商值校验文件数与路径长度，再申请域。单文件上限为 524292 字节减去 38 字节头和相对路径的 UTF-8 字节数。外部 VM 负责落实 vCPU、进程和工作区资源限制。
- `broker-fd-v1` 使用宿主单调时钟与本地或 OJ 判定。72 字节回执包含在 196 字节快照内，wall TSC 只投影到 `guest_elapsed_tsc_cycles`。公开结果沿用 v4 的环境指纹和分榜规则。

## 恢复

队列持有工作区 flock。每次准备前原子写入本地 `<run_id>/execution-lease.json`，分配成功后立即记录 boot ID 和 domain ID，再上传输入。队列重启时先检查旧任务的租约，再向相同 boot 查询并回收残留域。重复恢复已终结的租约可直接返回。中断的作业按队列规则记为 interrupted 或 cancelled。

托管池对同一句柄的并发销毁共用一次回收操作。若域回收结果不确定，必须等整机停机成功后才能确认租约已清理。停机失败时保留 `SandboxCleanupError`，Supervisor 标记 `cleanup_pending` 并停止派发。外部 VM 分配应答丢失、boot ID 不匹配、对账失败或回收未确认时，队列也会停止派发。M1 仅支持按域查询，丢失域 ID 时需要部署方核实旧 VM 的资源处置。诊断日志、租约、端点路径仅保存在本机。

托管回归见 `test/vexelos-vm-pool-phase3.test.js`，使用真实子进程和模拟 UDS guest。外部端点回归用 `test/vexelos-executor-phase2.test.js` 的 UDS 模拟 guest 与自制 PDF，覆盖 FD 3、计分、交卷后断连、共享域、超时和 SIGKILL 后恢复。
