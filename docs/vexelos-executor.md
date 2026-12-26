# VexelOS M1 执行契约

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

## 运行边界

- VM 由外部提供。宿主通过本地 UDS 与 vexel-brokerd 握手，核对 ABI、boot ID 和能力。M1 HELLO 缺少内核及 rootfs 证明，部署方负责校验计划里的镜像摘要和程序版本，并为专用 VM 分配独占端点。
- COM2 收发序号贯穿 broker 生命周期。同一进程对同一端点和锁定配置复用连接，描述能力、对账和连续多场评测只握手一次。空闲连接允许 Node 自然退出。调用方可在全部场次结束后调用 `VexelOsExecutor.close()`。关闭连接或退出进程后，重新从序号 1 握手前需要重启 broker。
- 默认 `vm_1to1` 使用并发 1。实验参数 `shared_vm_multi_domain` 在同一队列内按端点共用 VXCR 连接，按 domain ID 分派 FD 3、输出和回执。传输故障会影响同一连接上的所有域。DESTROY_CONFIRMED 确认域回收和剩余页数，整机生命周期由 VM 提供方负责。
- Agent 配置提供模型、参数和凭据来源。VM 内运行 `bin_path` 指定的原生 Broker FD v1 程序，以 `session.init` 开始。模型和 OJ 请求由宿主转发。当前宿主模型适配器要求服务支持 `/chat/completions`。测试注入模拟推理。
- `session_memory` 默认 `128m`，可填写字节数或使用二进制单位 `k`、`m`，范围为 64 KiB 至 128 MiB，须按 4096 字节整页对齐。宿主将同一额度写入运行记录与环境指纹，按页发送给 broker。若 HELLO_ACK 声明更低的 `max_session_quota_pages`，超限任务在分配域前失败。旧版 VexelOS 计划需重新生成以锁定配额。
- 宿主上传 `problems.pdf` 与 `attachments/` 中的文件，合计最多 16 个。含目录前缀的相对路径最多 90 个 UTF-8 字节。M1 单文件上限为 524292 字节减去 38 字节头和相对路径的 UTF-8 字节数。外部 VM 负责落实 vCPU、进程和工作区资源限制。
- `broker-fd-v1` 使用宿主单调时钟与本地或 OJ 判定。72 字节回执包含在 196 字节快照内，wall TSC 只投影到 `guest_elapsed_tsc_cycles`。公开结果沿用 v4 的环境指纹和分榜规则。

## 恢复

队列持有工作区 flock。每次准备前原子写入本地 `<run_id>/execution-lease.json`，分配成功后立即记录 boot ID 和 domain ID，再上传输入。队列重启时先检查旧任务的租约，再向相同 boot 查询并回收残留域。重复恢复已终结的租约可直接返回。中断的作业按队列规则记为 interrupted 或 cancelled。

若分配应答丢失、boot ID 不匹配、对账失败或回收未确认，队列停止派发。M1 仅支持按域查询，丢失域 ID 时需要部署方核实旧 VM 的资源处置。诊断日志、租约、端点路径仅保存在本机。

本地回归用 `test/vexelos-executor-phase2.test.js` 的 UDS 模拟 guest 与自制 PDF，覆盖 FD 3、计分、交卷后断连、共享域、超时和 SIGKILL 后恢复。
