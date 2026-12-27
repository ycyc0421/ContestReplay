# Phase 4-A · M5-A 对照实验

`cr bench compare controls.json --driver /absolute/path/to/site-driver --out runs/m5-01 --json`

输出目录须不存在。生成 `comparison.json` 和 `comparison.md`，不进入 results 合并或排名。`--json` 同时打印 JSON。当前仓库提供编排和统计，**不含现场驱动或 Linux KVM Guest 配置**；必须提供可信宿主可执行文件，不可使用参赛代码作为驱动。

`controls.json` 必填 `cpuset`（如 `0-7`）、`vcpus`、`ram_bytes`（正整数总预算）、`contest_id`、`data_version`（字符串），以及 `pdf_sha256`、`tests_sha256`、`replay_sha256`、`protocol_fingerprint`（各 64 位小写十六进制）。使用同一合成 PDF、测试数据和确定性模型回放，不调用付费模型。

每次 `taskset -c <cpuset> <driver> '<JSON>'` 传入一个 `{group, concurrency, startup, controls}`。仅继承 PATH。按 N=1/2/4/8 串行运行 cold、hot，分别轮换组序。驱动负责校验输入摘要、对真实工作进程（含 Docker daemon 启动的容器及 VMM）落实绑核和总配额、冷重置或热预热、同步启动 N 个域、测量、清理。不能确认时非零退出，不输出凭据。编排器校验回报一致性，不能独立证明宿主配置。

stdout 只写一个 JSON，包含实测的上述四字段以及以下字段（完整 stub 见 `test/compare.test.js`）：

- `host`：A `linux`，B `linux-kvm`，C/D `vexelos-kvm`；`environment_fingerprint` 为该批统一的 EnvironmentFingerprintV1，A/B 使用 Docker，C 独占 VM，D 共享 VM。不可跨组混算；同组只允许不同 N 调整资源限制。
- `host_cpu_ms`、`host_cpu_steal_ms`、`peak_memory_bytes` 为整批宿主实测值，VM 只计一次。未知填 null；CPU 需求估计为实际 CPU 加被抢占时间，不是实际消耗。边际内存为同组同启动条件相邻两档峰值差除以域数差。
- `domains` 每项含唯一 `run_id`、`vm_id`（A null，B/D 同机，C 各异）、`status`（completed/void）、`fault_affected` 布尔值、`wall_ms`、`tool_ms` 数组、可空 `oncpu_cycles`、`runnable_wait_cycles`。耗时按最近秩，工具按单次调用汇总；Jain 使用有效域 oncpu，缺失或全零不计算。禁止用 guest TSC 代替宿主 CPU。

## 报告 v2

- 每个 cell 保留原始域和宿主读数。防混键增加 group、host。B/C/D 必须提供非空的 Guest kernel_sha。每个 N 和启动方式内，A/B 允许内核不同，C/D 允许拓扑不同；各对其余指纹输入（含镜像、资源限制、工具链）须一致。
- completed 且 fault_affected=true 为矛盾样本，整次拒绝。void 可以未受故障波及。完成率和作废率分母为 N，affected_domains 只计明确标记的域。wall、tool 和 cycles 只取有效完成域。无有效域或无工具调用时对应统计为 null。含作废域的整批 CPU、steal、需求和峰值统计为 null，相邻档任一峰值缺失则边际值也缺失。
- oncpu_cycles 为实际运行周期，runnable_wait_cycles 为可运行但等待调度的周期，分别对有效域求和，任一有效域缺该项则该项为 null。Jain = (Σoncpu)² / (有效域数 × Σoncpu²)。驱动须统一计数频率、范围和采样窗口，无法提供可比周期时填 null。周期不折算为宿主毫秒。
- deltas 按相同 N 和启动方式列出 B-A、D-C、D-B 共 24 项，按左减右计算各指标（含分位数之差，率为 0–1 比例之差）。两组有效完成域数不同时，oncpu_cycles 和 runnable_wait_cycles 的总量差值均为 null，其余指标仍按各自口径计算。任一侧缺失则差值为 null，Markdown 显示 —。

## CLI 失败与重试

仅接收一个控制文件，driver 须为可执行文件，cpuset 范围须升序。默认输出 runs/cross-backend。输入及目录冲突检查通过后才执行驱动，全部样本通过后独占创建报告目录。SIGINT/SIGTERM 传给取消逻辑，向当前驱动发送 SIGTERM，等待驱动退出且标准流关闭后才返回 cancelled。驱动须在退出前清理子任务；若驱动持续运行，CLI 会继续等待。驱动失败或取消后可原路径重试。已有目录始终拒绝覆盖。

退出码 0 表示成功，3 对应输入错误 validation_error 或目录冲突 conflict，2 对应驱动或回报失败 run_failed、取消 cancelled，1 对应其他 I/O 错误。驱动退出异常、回报解析或一致性检查失败时，错误仅附编排器生成的组别/并发数/启动方式（例如 A/1/cold），不回显驱动输出或原始错误。--json 失败时输出含 ok=false、code、error 的对象。
