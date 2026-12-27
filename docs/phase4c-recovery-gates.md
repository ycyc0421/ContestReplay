# Phase 4-C 合成恢复回归报告

基线 `6fb435d7500ff805dfa44f276185c9e91369d3ae`，范围见 [路线图](roadmap-phase3.md#phase-4-c安全与混沌故障注入门禁对齐-vexelos-m5-b)。审阅时以包含此报告的提交为准。本报告只记录本机单测证据，生产准入尚待专职测试。

## 复核

在已按锁文件安装依赖的工作树根目录执行 `pnpm test:recovery --reporter=verbose`。入口 [test/recovery.spec.js](../test/recovery.spec.js) 直接导入 runner 源码，任一断言失败返回非零。该入口也在 `pnpm test` 首步执行。实际环境 Node 26.12.1、pnpm 12.17.0、Vitest 5.1.1，11/11 通过。静态检查 `node --check test/recovery.spec.js` 和 `pnpm exec tsc --noEmit` 通过，后者覆盖 runner。

每例使用工作树内临时目录。队列使用 demo 计划、模拟日期与模拟 executor 接口，读写真实批次及租约。中断由上一任持有者的落盘状态表示。测试名可直接对应 verbose 输出。

| 用例 | 可复核的处理结果 |
| --- | --- |
| interruption before Prepare | 进入 Prepare 之前无租约，dispatch 将旧任务标为 interrupted / executor_lost，零对账。 |
| restart before allocation | preparing 缺句柄，无法证明分配结果，抛 SandboxCleanupError，保留 running 及原租约，下一批保持 queued，禁止导出。此分支需外部确认清理，尚无自动终态。 |
| restart during upload | preparing 已有域句柄，按下述两轮对账检查。 |
| restart after submission | running 已有交卷及远端 ID，未获判定，按两轮对账检查。 |
| restart before destroy | settling 尚无终局事件，按两轮对账检查。 |
| completed control | exportRun 汇总两轮各自重复出现的 response / usage，输入 22、输出 14、轮数 2。 |
| disconnect | SharedVmBlastRadiusCoordinator 将同实例两域通知为 void / sandbox_exited，保留崩溃标记。销毁未确认时保留登记，确认后移除，另一实例同号域仍登记且未收到通知。 |
| receipt tool_subdomain / session / permission denied | 三份合成二进制快照经实际解码与投影，核对 run、实例、域、OOM 标记及范围、拒绝计数。拒绝计数 3 时 OOM 为 false / none。 |
| judge failure after delivery | 模拟时钟推进 match 轮询，交付一次后收到 CRASHED，settle 拒绝，状态 judge_error，事件止于 judge_error，无 WA。 |

两轮对账均核对 run ID 和完整句柄。首次 uncertain 时原租约保持，跨批次派发受阻。确认 cleaned 后租约 terminal，旧任务 interrupted / executor_lost，仅新 run 执行一次。恢复前后 exportRun 均拒绝未完成日志，重复恢复没有第三次对账。

## 证据边界

计费证据限于本机不重派与按轮去重。隔离证据限于协调器通知和回执归属。回执单测只验证遥测，权限拒绝和工具域 OOM 本身没有判题结论。断链通知、队列恢复、判题失败分别在各自接口验证。专职测试方仍需核验真实进程中断及持久化时序、真实链路与 VM 回收、内核资源和权限隔离、跨会话数据保密、端到端终态、外部账单及远端判题对账。未执行生产验收。
