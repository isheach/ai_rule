# 会话操作与验收

将命令式请求直接发送到 Codex 聊天中。完整作用域和角色边界以 [AGENTS.md](../AGENTS.md) 为准，运行过程见 [调度 Skill](../skills/multi-agent-dispatch/SKILL.md)。

## 全新会话与默认

独立新会话的一般任务默认使用 Astra → 订阅 GPT-6.2 Sol Max → DSH/OpenCode Go DSF，峰谷为模式 1。入口、截止层和派发方可独立指定。路径到 Sol 为止时，Sol 自己完成并验收，所有更下游的代理调用都超出路径。路径允许时，主机操作/验收、写作、绘图或图像生成与识别交 GPT-6.1 Terra Max，使用与 Sol 相同的已选来源。已有会话设置和已受理任务继续沿用原记录。 [字段和完整入口示例](../skills/multi-agent-dispatch/references/dispatch-paths.md)

## 示例

| 对 Codex 说 | 会话效果 |
|---|---|
| 直接开始这项编码或研究任务。 | 独立新会话用订阅 Sol Max → OpenCode Go DSF，无需先声明。 |
| 仅这次，只用 Astra。 | 从 Astra 进入并结束，由 Astra 自己处理。 |
| 这次 Astra → Sol，到 Sol 为止。让 Sol 自己读和改文件。 | 本次从 Astra 进入并在 Sol 停止。Sol 使用订阅宿主实际授权的文件工具自行完成和验收，底层及协作代理均被截断。 |
| 本会话以后都走 Astra → Sol，到 Sol 为止。 | 由已验证的根保存 `entryStructure: "astra"` 与 `stopAt: "sol"`，应用到后续新任务。 |
| 我在 Sol 会话中直接开始这项任务，到 Sol 为止。 | `entryStructure: "sol"`、`stopAt: "sol"`，由真实 Sol 自行办理。 |
| 本会话恢复默认链路，Astra → Sol → DSH。 | 设置入口为 `astra`、截止为 `executor`、执行派发方为 `sol`，选择 DSH。若会话限制过允许代理，按用户授权恢复本链所需值。 |
| 这次 Astra 直派 Gemini，只审核我提供的这段材料。 | `entryStructure: "astra"`、`stopAt: "executor"`、`dispatchVia: "entry"`、`backend: "Gemini"`。Astra 等待官方 `agy` 的原执行回执。 |
| 这次让 Sol 派 Claude 做代码审查，由 Sol 验收。 | 截止到执行层，由 Sol 派发 `backend: "Claude"`，Sol 等待官方 `claude` 回执并验收。 |
| 这次 Astra 直派 OpenCode Go DSF，只允许这一种执行者。 | 使用已验证根的 DSH 根池，显式设 `backend: "DSH"`、`dispatchVia: "entry"` 和 `allowedAgents: ["dsh"]`。 |
| 这次由 API Sol 主持，允许它让 Gemini 和 Claude 各自核对一段材料。 | 配置好的模型作为独立子任务，父 handoff 的 `providerChildren` 逐一授权。整体仍由 Sol 验收。 |
| 本会话使用 DSH，先只读分析当前项目。 | 选择 DSH，按当前 Sol 来源及峰谷选项派发。 |
| 接着看另一个模块。 | 沿用已有选择，任务书换成当前模块。 |
| 本会话底层改用 WorkBuddy DSF，核对已批准项目的实验输入。 | 显式选择 WorkBuddy DSF 底层；协调来源与已有任务不变。 |
| 这次主机操作或验收交给 Terra，完成后关闭 CUA。 | 专家任务；只在宿主实际提供 Terra/CUA 时执行，限定范围结束后关闭。 |
| 这篇文稿或这张图交给 Terra。 | 写作可直接返回文本；图像只在有实际图像工具或预注册动作时执行。 |
| 让 Sol 请 Luna 核对这段分析，整体仍由 Sol 负责。 | 由 Sol 按当前来源派发，子任务沿用父任务权限和剩余预算。API 协作需对应模型就绪和明确的计费授权。 |
| 这两个 DeepSeek 渠道的时段和费用有什么区别？ | 保留会话选择。 |
| 本会话的 Sol 主控切到 API。 | 为后续任务设置 API 协调来源；付费调用仍需授权。 |
| 仅本次用订阅 Sol。 | 一次性覆盖协调来源，用完恢复本会话的既有来源。 |
| 仅本次使用 WorkBuddy DSF。 | 一次性覆盖底层，沿用适用的项目授权和协调来源。 |
| 本会话用峰谷模式 2。 | 更新当前 DSH 会话的日程选择。 |
| 改用原生 A。 | 选择 A。若此时来源为 API，报告组合限制，等待明确选择受支持来源。 |

已经安装规则时，一句明确的选择及本轮目标即可。只说 “DSF” 时沿用已明确的 DSH 或 WorkBuddy DSF 渠道，独立新会话的默认是 DSH/OpenCode Go DSF。单次路径使用任务字段或原生 hold。调整持久设置时，只有明确变更的字段用于后续任务。保留已受理任务的归属、路径和会话。 [持久设置和一次性覆盖](../skills/multi-agent-dispatch/references/dispatch-paths.md#会话设置与仅本次覆盖)

## 有任务的会话重读

可在旧会话发送：

> 请原任务所有者重读当前生效的 AGENTS 和 multi-agent-dispatch Skill，恢复已验证根的路径、会话设置和已批准范围。已受理任务按已有回执从原入口继续。

已有越级派单的任务按 Skill 的验收与交接步骤处理。保留已有成果及运行环境。Astra 移交原 ID、幂等键、归属、cwd、授权和已知状态，真实 Sol 在能安全访问时继续查询与验收。无法接续进程所有权时，由原入口完成。 [安全交接步骤](../skills/multi-agent-dispatch/SKILL.md#4-验收恢复与交接)

## 行为验收

用已批准的后续任务核对相关变化。

| 核对场景 | 应见证据 |
|---|---|
| 全新独立会话 | 实际为订阅来源、`gpt-6.2-sol`/max，底层为 OpenCode Go `deepseek-v4.1-flash`；未自动改用 WorkBuddy DSF、A 或 API。 |
| Astra → Sol 到此为止 | 订阅 Sol 使用自己的宿主已授权工具，或 API Sol 返回只读文本。没有本次任务的 DSF、Gemini、Claude、Terra 或 Luna 派发回执。 |
| Astra 直派或 Sol 派 Gemini/Claude | 调用记录可核对本次派发方，回执显示指定的官方 CLI 后端、实际任务 ID 和可得会话 ID。改变 DSH 峰谷时选定的后端沿用原值。 |
| 订阅 Sol 派外部任务 | 宿主记录真实 Sol ID、模型与档位，提交者为该 Sol，执行回执来自选定 Harness。 |
| API Sol 派外部任务 | 协调回执有 Responses 请求和下游实际任务 ID、状态、返回模型及已知用量。 |
| Sol 请 Terra 或 Luna 协作 | 记录由 Sol 发起，子任务使用同一来源、权限和预算。父回执带实际子任务终态和可得用量，原 Harness 仍拥有其运行任务。 |
| Terra 专家任务 | 实际模型/工具与任务匹配；纯写作有文本结果；动作任务有本地回执；限定范围 CUA 已关闭。API Terra 只出现预注册动作名称，没有通用桌面或图像驱动声明。 |
| 显式换一项会话设置 | 新选择用于后续任务，原任务归属和其他有效设置可从记录恢复。 |
| 限定一次或只讨论某模型 | 一次任务采用明确覆盖，其余沿会话记录。讨论本身保留记录。 |
| 同一会话继续或压缩上下文 | 从可信记录恢复设置、原授权、任务和协调归属。 |
| 后端未部署、权限受限或结果未知 | 可见的阻塞与原任务状态，后续决定有真实用户依据。 |
| 发现工具在主会话时间线集中展示 | 用宿主的实际调用记录核实发起者。DSH 回执用于验证执行层。 |
| API 配额变化 | 新装显示 100；旧缺字段显示 24；已有 96 经显式升级变为 100，且 `rate.bin`/审计记录未被重置。 |

变更规则、安装、调用路径和业务结果是各自可核验的事项。实际环境的证据要求见 [实现与验收](implementation.md)。
