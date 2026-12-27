# Phase 4-C 离线恢复回归报告

基线 `6fb435d7500ff805dfa44f276185c9e91369d3ae`。本系列在 `47b3324` 上整合 `b63a3b4f0cc81912cec5e94d855c53d65b372907` 的 JSON 门禁，保留其十个检查 ID 和 v1 输出契约。范围来自 [Phase 4-C](roadmap-phase3.md#phase-4-c安全与混沌故障注入门禁对齐-vexelos-m5-b) 的离线子集。生产准入仍待专职测试。

## 复核入口

Linux、Node.js 24、可用的 flock 和 /proc/self/fd。在仓库根目录使用与待验版本一致的 dist 模块。定向入口直接加载已有 JS，CI 的 test/*.test.js 通配符也覆盖此文件。

| 命令 | 本机 Node 24.22.1 结果 |
| --- | --- |
| `node --test test/chaos-gate.test.js` 或 `pnpm test:recovery` | 实测前者，4/4 通过，涵盖 CLI 成败、业务失败分类与清理、模拟文件打开拒绝 |
| `node benchmarks/chaos/gate.js` | 正常执行退出码 0，20/20 pass，failed 为 0。模拟临时目录创建失败时退出码 1，仍输出单行 JSON |
| `node --check benchmarks/chaos/gate.js` 、`node --check test/chaos-gate.test.js` 和 `node --check test/chaos-gate-mock.js` | 均通过 |
| `node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck --target ES2023 --module NodeNext --noUncheckedIndexedAccess runner/executor/types.ts` | 833fb65 阶段通过 |

本次使用 833fb65 阶段按测试依赖定向转译的 dist，修改范围为门禁、测试及报告。用 [门禁](../benchmarks/chaos/gate.js) 输出的单行 JSON 对照 [测试清单](../test/chaos-gate.test.js)。放行要求退出码 0、schema_version 1、kind 为 chaos-regression、mode 为 simulated、passed 为 true、failed 为 0，并且检查 ID 完整且全部通过。失败项仅含 ID、状态和 invariant 或 infrastructure 分类。负向测试检查原始异常内容未进入报告，并核验成功和失败后临时工作区均已删除。

## 环境与业务失败分类

临时工作区建在 realpath(tmpdir()) 下。临时空间准备与清理、flock 和样例文件可用性、/proc/self/fd 与样例文件写入属于环境阶段，异常标为 infrastructure。进入解码、配额、队列、回收、判题和导出检查后，未预期的异常标为 invariant。CLI 负向用例在独立 Node 子进程中模拟 mkdtemp 抛出断言错误，验证 infrastructure。解码器模拟抛出普通 Error，验证 invariant。两个用例均核对输出脱敏。

## 恢复及判题证据

1. **恢复接口**。实际 dispatch 接收模拟执行结果 sandbox_cleanup_failed 并持久化 running。Supervisor 写租约，恢复调用核对 mode、workspace_root、run_ids 和完整 handles。VexelOsExecutor.reconcile 消费模拟 querySession / destroySession 回执。残余页数为 1 时核对真实 uncertain 结果，归零后核对 stopped 和 cleaned=true，以及两轮调用的域 ID。分配前的容器后端走 DockerExecutor.reconcile，移除操作全部由 mock 接收。cleanup_pending 单独检查取消回调合并、租约保留和重复恢复。
2. **CI 入口**。定向测试统一使用 node:test 和 dist/*.js。已移除独立 Vitest 恢复套件，标准 CI 测试通配符只收集一份。
3. **判题时序**。judge_failure 使用固定赛时，等待模拟提交微任务完成并检查 submission_delivered，随后由 settle 主动首次轮询。周期设为 60 秒，断言恰好一次投递、一次轮询、一次故障通知。CRASHED 导致 judge_error、结算拒绝，后续提交返回 judge_unavailable，事件中没有 WA。

## 检查矩阵

| JSON 检查 | 实际断言 |
| --- | --- |
| restart_before_allocation、restart_upload、restart_after_submission、restart_before_destroy | 分配前无句柄、上传中已绑定、match 实际提交并获模拟远端 ID 后仍待判、销毁前已结算。清理未确认时阻止下一批，原租约保持。确认后仅新 run 执行，旧任务 interrupted / executor_lost，旧日志保持原样，exportRun 拒绝未完成结果，exportBatch 的 results 为空。 |
| restart_before_prepare、restart_unknown_allocation | 尚无租约时直接中断。VM preparing 无句柄时保留 running，核对 SandboxCleanupError 的原因为 Unknown VexelOS allocation，零对账并阻止派发，缺少自动终态。 |
| restart_cleanup_pending、legacy_lease | 取消绑定正确域，重复取消共用一次回调，终态后恢复不再对账。历史工作区从独立 v1 批次 JSON 和租约恢复，原 run 仅清理一次。 |
| shared_vm_crash、shared_vm_disconnect | 同实例两域各收到一次 void / sandbox_exited 及 unavailable_crash。核对回调接收者、句柄及 kernel_panic / transport_lost 原因。把回调状态写入合成终局日志，即使带正分，exportRun 仍拒绝 void。并发通知共用销毁结果，首次失败保留登记，重试成功移除。核对 onTeardown 的共享 Promise、回调次数和目标，另一实例同号域保持登记。 |
| tool_oom、session_oom、permission_denied、receipt_domain_mismatch | 内存 duplexPair 与现有 Guest 送入合成快照。VxCrTransport 按域接收，核验 OOM 范围、拒绝计数及投影身份。域不匹配时拒绝，两个域均未绑定该快照。 |
| usage_dedup、judge_failure | 两轮重复 response / usage 汇总为输入 22、输出 14。判题故障禁止再次交付，见上文。 |
| malformed_frames、session_paths | 合成帧解码与拒绝后关闭，路径、文件大小和父目录类型校验。另由 node:test 模拟父目录和末级打开拒绝，核验 O_NOFOLLOW 和描述符关闭。 |
| pid_policy_and_oom_scope、submission_quota_and_deadline | PID 配置与未知 OOM 码处理，VexelOsExecutor.prepare 拒绝超父级的会话和工具配额。createContest 核验提交上限、截止时刻、状态、事件及得分。 |

## 3-D 兼容性与限制

在 833fb65 阶段，临时目录中从 `0e1268cd632ec3348de02f42886495ab2c40f868` 读取 runner 依赖，叠加本系列的协调器、门禁和测试，定向执行同一 node:test 文件，当时 3/3 通过。本轮未重新执行 3-D 组合验证。常规中断通过 enqueue / dispatch 建立真实队列状态，历史用例直接从旧文件起步，覆盖 SQLite 版本首次恢复与再次读取。3-D 数据库代码未并入本分支。未验证数据库损坏、并发迁移和真实断电持久性。

计费证据限于本地派发、交卷次数及用量汇总。通知去重限于同一协调器内的注册对象。合成回执验证传输归属和遥测，权限计数及 OOM 标记没有独立的判题结论。专职测试方仍需验证真实进程中断、实际资源及权限隔离、跨会话保密、文件系统行为、VM 与链路回收、端到端终态、远端判题和外部账单。未执行生产验收。
