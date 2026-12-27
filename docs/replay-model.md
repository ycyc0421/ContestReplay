# Phase 3-C 宿主模型录制与回放

`runner/replay-model.ts` 在校验、参数锁定后的 Fetch 边界工作，不监听 TCP。原版 Docker Codex 仍连接 `model.sock`，VM 仍使用 `broker-fd-v1`。这是 runner 内部接口，不是新的 CLI 或公开结果格式。

- 录制：`const session = createReplayModel({ record: fetch })`，向 `runBench` 传 `replayModel: session` 和宿主密钥。自动化测试必须替换为模拟 Fetch。仅对有效完赛调用 `session.snapshot()`；按私有数据管理 JSON 录带，不提交仓库、不打包或导出。响应可能包含题面、答案、源码，Base64 **不是加密**。
- 回放：每个 run 单独 `createReplayModel({ tape })`，传同一个 `replayModel` 选项，省略 `key`。不回退到网络，不可与 `infer` / `brokerInfer` 混用。只替代模型，离线实验还应选本地判题。回放的 `protocol_id` 后缀为 `-replay-v1`，防止混入实跑榜单。
- 录带 `{ version: 1, turns: [...] }` 严格按序消费，每轮包含 `route`、`stream`、`digest`、`delay_ms`、`content_type`、`chunks`（Base64 响应字节块）。摘要为 canonical JSON 的 SHA-256，字段为 `model`、`messages`（Responses 用 `input`）、`tools`（默认 `[]`）和存在时的 `instructions` / `system`。数组顺序有意义。锁定参数不参与摘要；对照实验需另行固定配置。`delay_ms` 是开始到响应头的延迟，可在创建回放前调整，不模拟逐 token 时间。
- 同一会话仅允许一个在途请求。首个分歧锁死会话，`firstMismatch` 只含轮次、预期与实际摘要，不存请求正文。`assertComplete()` 为终态校验，未消费完即失败。`runBench` 将不完整回放作废并把分歧写入本机事件。

## VexelOS 对接边界

`model.infer.params.messages` 使用所选协议原生输入数组，允许附加原生 `tools` 和 `stream: true`。没有这些字段的 v1 请求仍然有效。宿主固定模型、输出预算、推理与服务档位，使用与 Docker 相同的路由和工具校验。`passthrough` 在无路径的 v1 中沿用 Chat Completions。

宿主消费 JSON 或 SSE，按轮返回一个 v1 响应；函数调用附在 `result.tool_calls`（`id`、`type: "function"`、`function: { name, arguments }`，参数为 JSON 字符串）。下一轮由代理按原生协议组装调用和工具结果。不会把上游头、密钥或错误正文转发到域内。v1 不新增逐 token 帧；原版 Codex 的域内 HTTP/SSE 适配、无网络能力运行、编译提交和回执核对需由 VexelOS 联合门禁验证。单文件测试使用内存帧和真实 Unix socket，不启动 VM。
