# Phase 4-A · M5-A 对照实验

`cr bench compare controls.json --driver /absolute/path/to/site-driver --out runs/m5-01 --json`

输出目录须不存在。生成 `comparison.json` 和 `comparison.md`，不进入 results 合并或排名。`--json` 同时打印 JSON。当前仓库提供编排和统计，**不含现场驱动或 Linux KVM Guest 配置**；必须提供可信宿主可执行文件，不可使用参赛代码作为驱动。

`controls.json` 必填 `cpuset`（如 `0-7`）、`vcpus`、`ram_bytes`（正整数总预算）、`contest_id`、`data_version`（字符串），以及 `pdf_sha256`、`tests_sha256`、`replay_sha256`、`protocol_fingerprint`（各 64 位小写十六进制）。使用同一合成 PDF、测试数据和确定性模型回放，不调用付费模型。

每次 `taskset -c <cpuset> <driver> '<JSON>'` 传入一个 `{group, concurrency, startup, controls}`。仅继承 PATH。按 N=1/2/4/8 串行运行 cold、hot，分别轮换组序。驱动负责校验输入摘要、对真实工作进程（含 Docker daemon 启动的容器及 VMM）落实绑核和总配额、冷重置或热预热、同步启动 N 个域、测量、清理。不能确认时非零退出，不输出凭据。编排器校验回报一致性，不能独立证明宿主配置。

stdout 只写一个 JSON，包含实测的上述四字段以及以下字段（完整 stub 见 `test/compare.test.js`）：

- `host`：A `linux`，B `linux-kvm`，C/D `vexelos-kvm`；`environment_fingerprint` 为该批统一的 EnvironmentFingerprintV1，A/B 使用 Docker，C 独占 VM，D 共享 VM。不可跨组混算；同组只允许不同 N 调整资源限制。
- `host_cpu_ms`、`host_cpu_steal_ms`、`peak_memory_bytes` 为整批宿主实测值，VM 只计一次。未知填 null；CPU 需求估计为实际 CPU 加被抢占时间，不是实际消耗。边际内存为同组同启动条件相邻两档峰值差除以域数差。
- `domains` 每项含唯一 `run_id`、`vm_id`（A null，B/D 同机，C 各异）、`status`（completed/void）、`fault_affected` 布尔值、`wall_ms`、`tool_ms` 数组、可空 `oncpu_cycles`、`runnable_wait_cycles`。耗时按最近秩，工具按单次调用汇总；Jain 使用所有域 oncpu，缺失或全零不计算。禁止用 guest TSC 代替宿主 CPU。
