# 等待接口与排障

实际操作按 [调度 Skill 的等待步骤](../skills/multi-agent-dispatch/SKILL.md#3-等到有结果)。首次部署、配置变化或遇到超时再核实宿主的有效工具期限。

| 参数 | 意义 | 当前 DSH 值 |
|---|---|---|
| `timeoutMs` | 整项任务的截止预算 | 默认 900000 ms，上限 3600000 ms |
| `waitMs` | 一次异步等待的窗口，任务结束可提前返回 | 默认 25000 ms，上限 60000 ms |
| `tool_timeout_sec` | 注册中的单次宿主工具期限 | 安装器示例 3700 秒，使用本机实际生效值 |

Astra 等待实际接手者。订阅 Sol 或 Terra 使用宿主原生 agent ID，API Sol 使用 `sol-coordinator` 的协调 ID 与键，Astra 直派的 DSF、Gemini 或 Claude 使用原入口和回执。Sol 等待并验收自己派出的下游任务。协作沿用父任务的截止预算，终态随父任务返回。DSH `run_dsh_task` 和 `run_pool_task` 在服务内等待终态，WorkBuddy 的生命周期取决于实际加载的接口。 [路径与外部回执](../skills/multi-agent-dispatch/references/dispatch-paths.md#回执与恢复)

## 排障

| 现象 | 核实项 |
|---|---|
| 新的有界任务无法使用同步调用 | 检查宿主、客户端及服务单次期限能否覆盖任务预算和启停余量。采用当前期限支持的提交与等待。 |
| `wait` 正常返回 `running` | 单次窗口结束，按原 ID 和任务预算续等。 |
| 调用直接报超时、断连或 `unknown_after_disconnect` | 各层查自己的原任务回执，原执行所有者核实所属根或实例、锁与实际进程。 |
| 只看到工具成功、缺少业务结果 | 继续查询原接手者。结果由实际派发方按原回执和任务证据验收。 |
| 观察到上层重复状态和进度输出 | 从正常任务的调用记录检查 wait 参数和在哪些状态发出更新。 |

对比等待开销时记录由谁调用、提交形态、wait 次数与参数、终态、实际可得的上层用量。DSH 的内部推理用量独立计算。桥接器提供同步等待和事件式异步等待，实际模型调用次数取决于宿主处理工具返回的方式。

实现源在 [DSH MCP](../bridges/dsh/server.mjs)、[DSH 生命周期](../bridges/dsh/core.mjs)、[根池 MCP](../bridges/pool/server.mjs) 和 [API 协调 MCP](../bridges/sol/server.mjs)。 [Codex MCP 配置](https://learn.chatgpt.com/docs/extend/mcp)
