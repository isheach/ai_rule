---
name: multi-agent-dispatch
description: Route Codex tasks from Astra or GPT-6.2 Sol Max with an explicit stopping layer, such as Astra only or Astra to Sol only. Dispatch DSH, Gemini through Antigravity, or Claude Code directly from Astra or under Sol. Use for routing, changing or recovering session choices, direct Terra specialist work, and Sol collaboration with Terra or Luna across subscription and protected Responses API.
---
<!-- ai-rule-managed: 2026-12-02.dispatch-paths-r1 -->

# 多代理调度

按当前生效的 AGENTS 执行。先确定入口与截止层，再选择派发方和后端。独立新会话的一般任务默认 Astra → 订阅 GPT-6.2 Sol Max → DSH/OpenCode Go DSF。“Astra → Sol，到 Sol 为止”由 Sol 自己完成和验收，截止层禁止本次任务派发 DSF、Gemini、Claude 和 Terra/Luna 协作。用户明确选择 Gemini、Antigravity Claude 或普通 Claude Code 时，按本次路径由 Astra 直接派发或由 Sol 派发。Antigravity 的内容外发、Google 用量和图片附件按 [统一参考](references/antigravity-usage.md) 核对。读取 [路径字段、覆盖、官方 CLI 与回执](references/dispatch-paths.md)。

已启用常驻运行时的宿主按 [DSH 入口与控制权](references/dsh.md#常驻运行时) 附带稳定 DSF 标识和 controller epoch。订阅 Sol 可以由真实宿主直接进入。用户在控制台改日程或账号时，按已有受理回执和新设置的作用域继续。

按所选后端读取 [DSH 与峰谷设置](references/dsh.md)、[WorkBuddy DSF](references/workbuddy.md)、[模式 2 峰时交接](references/workbuddy-peak.md)、[HY4](references/hy4.md) 或 [Terra 专家入口](references/terra-api.md)。

## 1. 恢复选择并核实目标

- 从已验证根恢复 `entryStructure`、`stopAt`、`dispatchVia`、`allowedAgents`，并从当前会话、可信交接或持久记录恢复 `coordinator_mode`、`session_mode`、`scheduleMode` 与活动任务。独立新会话采用 AGENTS 的默认值。明确设置以后执行路径时，由已验证根调用 `set_dispatch_path`。一次性 API 或程序宿主任务在提交时传路径字段。一次性订阅 Sol 使用真实宿主 spawn 时，由根调用 `hold_dispatch_path`，在收到所属 Sol 的终态后用原 `holdId` 释放。核对 [覆盖与持有](references/dispatch-paths.md#会话设置与仅本次覆盖)。
- 源的设置工具由 Astra 使用。在装有 `sol-coordinator` 的宿主中，按下方方法取得 `context`，以 `get_sol_coordinator_mode` 读回当前根。用户明确要在会话内切换时调用 `set_sol_coordinator_mode`，传 `mode: "api"` 或 `mode: "subscription"`。一次性 API 选择在本次的 `start_sol_coordination` 或 `run_sol_coordination` 传 `coordinatorMode: "api"`，一次性订阅选择直接走原生调度。
- 恢复的选择缺乏依据时先找原记录，仍不明确再澄清。保留活跃任务的原所有者和回执。DSH 的预准入例外见相应入口。
- Astra 核实选择和使用交接入口所需的宿主、目标与授权信息。接手者区分执行工具与操作目标，核实目标机器、账号或令牌、绝对路径和实际可用权限。沿用仍适用的证据，实际变更或失败时复核受影响项。Linux shell 是其自身的运行证据。以已核实的端点连接状态或原任务回执判断目标是否断连。
- 所选入口无法受理时，Astra 报告入口、模型、认证或权限的具体阻塞和证据。受理后的阻塞由接手者报告。保留原来源和入口，由原所有者继续能独立完成的源码修改和离线验证。Windows 部署从已核实的提交、绝对源码路径与实际本机身份开始。本机接续采用目标宿主实际支持的方式。

### 聊天里的执行模型和思考强度

用户说「这个聊天 DSF 用 high，Gemini 用 Neon medium」时，在当前可信根分别调用 `set_executor_settings`。用 `get_executor_settings` 读回。聊天可以随时改，新子代理沿用各自后端的聊天设置。未指定时，DSF 使用 `deepseek-v4.1-flash/max`，Gemini 使用 `gemini-4-hydrogen-low`。DSF 支持 low、high、max，Gemini Hydrogen 和 Neon 支持 low、medium、high、xhigh，Carbon 支持前三档。

「这套叫文献复核」传 `saveAs`。「沿用文献复核」传 `settingsRef`，也可以引用原回执的 `settings_ref`。跨聊天只复制模型与档位，新任务使用本聊天自己的目录、权限和历史。原执行会话续跑沿用已记录的模型与档位。只指定本次则在新任务传 `model`、`reasoningEffort` 或 `settingsRef`。设置与选择执行后端、Sol 来源及 Google 用量决定分别处理；用量决定可按本机有效 AGENTS 委托给 Sol，仍显式传 `acceptAntigravityUsage:true`，内容与图片按原门禁。

旧聊天尚未加载新工具时，从实际注册的中央 `dsh-framework` 找到 `bridges/pool/cli.mjs` 和配置路径，在当前聊天用 `worker-settings --config <配置路径>` 查询。指定时加 `--backend DSH --effort high` 或 `--backend Gemini --model Neon --effort medium`，可选 `--save-as 文献复核`、`--ref 文献复核`。

### 获取根会话上下文

使用 `dsh-root-pool` 的订阅 Sol 或使用 `sol-coordinator` 的 Astra，在自己的 Codex 执行宿主运行已注册入口旁的辅助程序。以下是 Windows PowerShell 示例，将 `$service` 设为实际所用服务名。

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $service = 'dsh-root-pool'
    $registration = codex mcp get $service --json
    if ($LASTEXITCODE -ne 0) { throw "无法读取当前 Codex 注册 $service" }
    $transport = (($registration -join [Environment]::NewLine) | ConvertFrom-Json).transport
    $arguments = @($transport.args)
    $position = [Array]::IndexOf($arguments, '--config')
    if ($position -lt 1 -or $position + 1 -ge $arguments.Count) { throw '未找到已注册的 --config' }
    $entry = $arguments[0]
    $config = $arguments[$position + 1]
    $absolutePath = '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)'
    if ($entry -notmatch $absolutePath -or $config -notmatch $absolutePath) { throw '注册未提供绝对入口及配置路径' }
    $helper = Join-Path (Split-Path -Parent $entry) 'cli.mjs'
    & ($transport.command) $helper context --config $config
}
```

使用同一注册的 `transport.command` 和 `args` 取得辅助程序及配置。把其 `context_ref` 作为工具的 `context`，过期后从同一宿主刷新。辅助程序按宿主提供的 `CODEX_THREAD_ID` 在该宿主的 `CODEX_HOME/sessions`（默认 `~/.codex/sessions`）匹配 rollout，并在调用时重新核实根及父链。

保护上下文文件和完整注册内容。使用宿主实际线程证据，不手填根、子会话、lease，也不依赖 stdio MCP 获得线程变量。若当前会话报告 `unknown MCP server`，检查其已加载工具及本机注册。若辅助程序报告 `exact rollout metadata not found`，在能保存自身 rollout 并加载该注册的本机 Codex 会话中重新获取引用。普通 PowerShell 的 `broker-status` 只验证该进程的 Windows 令牌，实际宿主仍须用自己的引用调用 `get_sol_coordinator_mode`。

## 2. 交接一份完整任务

Astra 根据本次路径确定接手者，明确交付目标、范围、授权和验收条件。停在 Astra 时直接完成。允许派发时一次交接，随后等待所属执行者。详细研究、业务资料核对和实施规划由接手者负责。已受理任务沿用原所有者和回执。

| 路径或任务 | 派发与执行 | 验收 |
|---|---|---|
| 只用 Astra | `entryStructure: "astra"`、`stopAt: "astra"`。Astra 自己做。 | Astra |
| Astra → Sol 到此为止，或直接 Sol 到此为止 | `stopAt: "sol"`。GPT-6.2 Sol Max 用真实宿主授权工具或 API 的只读文本能力自己做。 | Sol |
| 默认一般编码、研究、工作 | `stopAt: "executor"`、`dispatchVia: "sol"`。Sol 选择适用的执行入口，默认 DSH/OpenCode Go DSF。 | Sol |
| 明确由 Astra 直派 DSF、Gemini 或 Claude | `entryStructure: "astra"`、`stopAt: "executor"`、`dispatchVia: "entry"`，显式传后端。 | Astra 等待原回执并验收 |
| 明确由 Sol 派 DSH、Gemini 或 Claude | `stopAt: "executor"`、`dispatchVia: "sol"`，显式传后端。 | Sol 等待原回执并验收 |
| 主机操作/验收、写作、绘图或图像生成与识别 | 路径允许时交 GPT-6.1 Terra Max。仅使用实际提供的工具。 | Terra |

- DSH 默认模型为 `deepseek-v4.1-flash`、max。WorkBuddy DSF 使用 `deepseek-v4-flash`，按明确选择或既有模式 2 的合格峰时任务派发。显式 Gemini、Antigravity Claude 和普通 Claude Code 使用各自官方 CLI，DSH 峰谷不改写它们。Antigravity 的 Google 用量、内容外发和图片附件按 [统一参考](references/antigravity-usage.md) 核对；Antigravity Claude 是直接后端，不是 API peer。路径拒绝、CLI 未配置或认证失败时，保留原后端和具体阻塞。
- A 模式由原生 Sol 规划、执行、分析和自审。只有 `stopAt: "executor"` 且允许相应代理时，Sol 才能请 Terra 或 Luna 接手独立协作任务。外部 Harness 继续负责自己的执行和监守。
- Terra 专家任务不默认改走 DSF 或 WorkBuddy，也不在订阅和 API 间自动回退。订阅来源只用宿主实际提供并已核对的 Terra 代理、CUA/主机工具或图像工具；未提供时报告能力不可用。
- 纯写作可直接返回文本，不要求工具动作。主机操作/验收、图像生成或识别只通过实际提供的 CUA/图像工具或项目预注册动作；证据取本地回执或调用记录，不取模型自述。限定范围的 CUA 工作完成、失败或取消后关闭该范围，不影响无关窗口、进程或任务。
- API Terra 固定使用 [Terra 专家入口](references/terra-api.md) 的 `bridges/terra/protected.mjs` 与 `bridges/terra/cli.mjs`。上游只经 `bridges/sol/broker.mjs` 的 `brokerCall` 到已安装 Windows 凭据代理；模型 `gpt-6.1-terra`、`reasoning.effort=max`。只调用宿主实际提供并已预注册的有限动作，模型只选动作名，不能传路径、命令、脚本或插件，`allowWrite` 默认关闭。不得声称有通用桌面、CUA 或图像驱动；未提供相应动作时报告不可用。

Astra 转交已核实的宿主、入口与目标端绝对 `cwd`，连同本次路径、当前输入、已批准的读写和原生命令、时间预算、限制及相关可共享记忆。Terra 任务写明专家能力、来源、工具范围、证据及限定范围 CUA 的关闭条件。Sol 在截止于自身或 A 模式时自行执行。派发外部 Harness 时要求报告实际变更、命令和退出码、可核实结果和未完成检查。派发方根据验收结果按需交回原执行者修订。

按所选入口传原任务的非秘密 `idempotencyKey` 和相应的权限参数。项目已有批准时，在支持的 `authorizationNote` 中引用批准来源。新独立工作或有意修订使用新键，原提交的回执查询使用原键。恢复和续跑步骤见各入口。

### 公共路由字段与示例

宿主根据用户请求显式设置 `purpose`，一般任务可省略。专家值为 `computer_operation`、`acceptance`、`writing`、`image_generation`、`image_recognition`。向执行层派发时，一般任务省略 `backend` 解析为 DSH，专家任务省略 `backend` 解析为 Terra。Gemini 和 Claude 在 MCP 中使用显示名 `Gemini`、`Claude`。详细组合及参数见 [接口与例子](references/dispatch-paths.md#接口与例子)。

只读 CLI 解析示例（不调用模型，不需凭据）：

```powershell
node bridges/dispatch/cli.mjs resolve --source subscription --purpose writing
```

其 JSON 中应可核对以下字段（省略其他字段）：

```json
{"source":"subscription","purpose":"writing","layer":"specialist","backend_source":"default","executor":{"backend":"terra","model":"gpt-6.1-terra","reasoning_effort":"max","transport":"native-terra"}}
```

订阅来源的 `dsh-root-pool` 的 `start_pool_task`/`run_pool_task` 对专家任务返回 `native_handoff`，不伪造任务 ID、不调用模型；`resolve_layer_dispatch` 只返回解析计划，宿主据此启动真实的原生 `gpt-6.1-terra`/max。API 来源才由受保护 Terra client 执行。

API 入口使用 `start_sol_coordination` 或 `run_sol_coordination`。两者必填 `context`、`idempotencyKey`、`goal`、`cwd`、`permissionMode`、`acceptance`，可带本次路径字段。`start` 返回的 `task_id` 用于 `wait_sol_coordination` 的 `taskId`，同时传原键。`run` 在单次调用内等待。使用实际宿主签发的 `context_ref`，服务按父链、用途和有效期核实。API Sol 截止示例、直接执行者示例与其他字段见 [接口与例子](references/dispatch-paths.md#接口与例子)。

`run_sol_coordination` 示例（`start_sol_coordination` 使用相同的 handoff）：

```json
{
  "context": "<host-issued sol-coordinator context_ref>",
  "idempotencyKey": "<new stable key>",
  "coordinatorMode": "api",
  "purpose": "writing",
  "goal": "根据提供的材料写作所需文档章节。",
  "cwd": "<absolute approved project directory>",
  "permissionMode": "read-only",
  "acceptance": "所需章节完整、准确并以文本返回。",
  "acceptTerraCharges": true
}
```

API 的 `purpose:"writing"` 不要求 host capability，由受保护 Terra client 发真实 Responses；新任务只有 `acceptTerraCharges:true` 才进入该路径，缺失或 false 返回 `TERRA_BILLING_CONSENT_REQUIRED`，不查 status、不发送。若用户已为同一 API 项目作出明确且仍有效的计费授权，沿用该授权，后续直接传 true，不重复询问；`context`、`authorizationNote` 或调用者标签都不是计费授权。该布尔是每次新协调的显式同意，服务不另存已授权开关。

`computer_operation`、`acceptance`、`image_generation`、`image_recognition` 的 API Terra 路径只使用宿主实际注册的对应 `capabilities`：runtime 为每个已提供的能力生成一个无模型参数、至多执行一次的 bounded action；缺项返回 `DISPATCH_CAPABILITY_MISSING`，不伪造 GUI、桌面或图像后端。write-effect（`computer_operation`、`image_generation`）还要求 `workspace-write`；只读项不要求。纯 `writing` 不需要这些能力，已按上述真实 API 路径执行。`acceptance` 的 Terra 验收 action 与 Sol 在一般协调中复核 executor receipt 不同，后者仍由 Sol 按 receipt 作 `finish_coordination` 判定。

新装前置：Node ≥22；实际可用的 Codex 宿主；默认 DSH 需要已安装且可运行的 headless 路由 `opencode-go`/`deepseek-v4.1-flash`/max 和匹配工作区的协调配置。WorkBuddy DSF 不是新装前置，只有本机 `workbuddy` 入口/项目已配置并显式选择时可用；未配置的 API 请求返回 `WORKBUDDY_NOT_CONFIGURED`，不回退 DSH。API 来源还需已安装受保护 broker/`sol-coordinator` 配置；订阅来源由宿主提供真实原生模型。

### Codex 订阅 Sol

1. Astra 创建或恢复与本次模型、推理档位相符的真实 Sol，核对宿主 agent ID、模型及档位。一次性模型覆盖只作用于新派发，只有用户明确要求持续沿用时才保存。
2. 交接本次冻结的路径。Sol 在自身上下文核实路径和已加载工具。截止于 Sol 时由它使用宿主已授权工具自行执行和验收。向执行层派发时由 Sol 实际调用所选 MCP 的提交、查询、等待、取消或修订接口。工具缺失或调用拒绝时报告实际执行宿主和调用结果。
3. Astra 用宿主原生 wait 等待真实 agent ID。一个 Sol 可以并行协调多个独立任务，分别保存回执及归属。使用一次性 native hold 时，记录其覆盖同根新派发的时段，在该任务终态后由根释放。

### 多个 Sol 并行

普通订阅 DSH 任务按本规则可由 Astra 按需并行，无需每次重复取得并行授权。用户或项目有更窄限制时从其限制。各子任务须有独立范围、读写路径、资源和权限，并有明确时间收益。符合条件时，Astra 用 Codex 宿主提供的真实原生入口分别创建、核对和等待 `gpt-6.2-sol`/max。短小、同一任务、有依赖或冲突、只有一个可用入口或已受理的任务，按原所有者顺序处理。各 Sol 沿现有路由派发 DSH 并保留原有专家协作，禁止递归增开 Sol 或重复提交。DSH 根池调度下游任务。

每个 Sol 在自己的子会话核对当前路由和 workspace，保存授权 cwd、范围/能力、预算、原生 agent ID、下游原键、task_id、DSF ID/控制权及原回执，等待、续跑、取消和修订只沿原执行者/入口，不交叉复用上下文、会话、DSF ID、控制权或设置。走中央/根池 DSH 的 Sol 才从实际注册入口运行 `context --config`。API、原生 Sol 直连、专用后端及其他既有路线按自身入口，不套用根池 `context`。实际宿主 agent ID、返回模型/档位和实时入口是权威，相同根的配置项、只读状态和测试夹具不单独证明真实并行。

传统独立根池的全局 `running_cap` 默认 3，`binding_cap` 未配置时不限。启用中央托管运行时后，并行受当前容量、账户额度和准入约束，不套用 `running_cap` 默认 3。已验证根的路由和日程按根共享，托管运行时的默认执行设置也按根共享，兄弟任务不要改动共享设置。常驻运行时任务按受理时的设置执行，传统根池日程按原约定可能作用于运行中任务。单项差异用该入口支持的任务字段，如权限、范围、预算和托管模型/档位，需要不同根级设置时使用独立根或顺序处理。

DSH 的 `writes` 是 cwd 内的绝对文件，`writeScopes` 是 cwd 内的现有目录，`commands` 是逐条完整命令。它们是经本机工作区授权后交给执行者的任务指令，回执为 `task_instructions`，不是文件级强制校验。每个 Sol 按自己的任务范围完成验收。共享文件、资源、合并和集成验收统一由指定集成人负责，只有该人按授权执行唯一一次正式安装。

Astra 按各原生 agent ID 等候并协调依赖，不越级派发或抢占运行。保留现有共享查询作用域和明确允许的只读调度审计。取消、继续和修订等控制操作沿原执行者/控制权，不越权控制兄弟任务。例如 UI 优化与断连排查分给两个 Sol 时，使用各自的工作区和写入范围，正式服务、账号、托盘、代理等资源不共享正式写入，结果交指定集成人合并验收。

未知先按原键核实，容量、身份、工作区、权限等拒绝报告真实原因，顺序处理仍沿原路径和原角色。尊重宿主、根池、配额、峰谷、预算、权限和禁用项，不绕过限制，不制造额外费用或新付费探针。受保护 API、专用后端、原生 Sol 直连、既有路径/模型和已受理任务保持原规则。普通单 Sol 任务沿用原路径，不因本节增加额外步骤。

### OpenAI Responses API Sol

1. 使用实际会话的 `sol-coordinator` 提交。首次检查或入口变化时，核对 `get_sol_coordinator_mode` 的就绪状态及已选入口。沿用本次路径和已批准权限。截止在 API Sol 时明确传 `capability: "text-only"` 和 `permissionMode: "read-only"`，由 Sol 仅基于交接材料返回文本。需要本机文件、命令或其他宿主动作且当前入口无法执行时，报告具体阻塞。使用专家路由前核对适用的 `purpose` 与 `acceptTerraCharges`。`workspace-write` 任务须传 `authorizationNote`。
2. DSH 首次转入另一个根池前，读取 `get_sol_schedule`。两条链共用同根池且模式一致时直接派单。来源开关只设置协调来源。显式 Gemini 或 Claude 派发使用已配置的官方 CLI 入口。
3. 可用同步 `run_sol_coordination` 时等待结果。需要提早取得 ID 或单次调用超时不足时，用 `start_sol_coordination` 和 `wait_sol_coordination`。查询、等待及取消使用原任务 ID 与键。一般任务允许派发时，API Sol 在工具循环中实际派发、验收或用原会话修订。API Sol 截止时只有完成回报工具。保留实际 Responses ID、模型、档位、用量和可得的执行回执。
4. API Sol 需要交给 Gemini 或普通 Claude Code 独立协作子任务时，在父 handoff 明确列出已授权的 `providerChildren`，并让本次路径允许对应代理。`claude` 指普通 Claude Code；Antigravity Claude 不在此列，它是明确的主/直达/执行后端。Gemini 子任务还须父 handoff 显式 `acceptAntigravityUsage:true` 且已有 Google 用量授权；缺省或 false 优先拒绝。Sol 用 `delegate_peer`，原子任务回执和可得的独立用量随父回执保存。 [协作参数和回执](references/dispatch-paths.md#接口与例子)

### 由 Sol 调用 Terra 或 Luna

1. 仅在本次路径允许对应协作代理时派发。Sol 交接协作目标、验收条件和相关可共享上下文。协作继承同一父任务的 `cwd`、`permissionMode`、`capability`、`writeScopes`、`writes`、`commands`、授权说明、约束与预算。三者执行已批准的读写和命令时使用同一权限边界。受理后使用原子任务 ID 与键恢复。
2. 订阅来源由 Sol 自己在真实宿主 spawn `gpt-6.1-terra` 或 `gpt-6-luna`，档位为 `max`，沿用父任务权限，用原生 wait 等待原 agent ID。记录实际返回的模型、档位、ID 和任务结果。宿主未加载该代理或相应操作能力时报告受阻。
3. 在使用 `dispatchLayeredTask` 的订阅适配宿主，Sol 的 `coordinate` 接收 `delegatePeer({ peer, goal, acceptance, contextSummary, idempotencyKey })`。宿主按原授权调用对应的 `nativeTerra.dispatch` 或 `nativeLuna.dispatch` 并等待实际终态。同一个子键重用原工作，变更工作使用新键。回执随父结果的 `peer_results` 返回。
4. API 来源在已授权的父 handoff 传 `acceptPeerCharges:true`。用 `get_sol_coordinator_mode` 查看 `delegate_peer_available` 和 `peer_api.terra`、`peer_api.luna`。API Sol 在自己的 Responses 循环调用 `delegate_peer({ peer, goal, acceptance, contextSummary })`，等待结果返回并继续负责整体验收。需要实际执行时，协作模型通过同一个已授权的 DSH 或 WorkBuddy DSF 入口调用 `delegate_work`。检查父回执的 `peer_results`、Responses、执行记录及合计 `usage`。缺授权、缺能力或未知状态按实际结果报告。

### Terra 专家任务

1. 订阅来源：按宿主实际提供的 Terra 代理或专家入口核对模型、档位和工具；不要把 `gpt-6.1-terra` 的 API 入口当成订阅代理，也不要把任务分配当成工具已就绪。纯写作返回文本即可；动作任务先核对 CUA/图像工具的实际能力和批准范围，完成后关闭限定范围。
2. API 来源：任务通过 `start/run_sol_coordination` 的 `purpose` 和 `acceptTerraCharges:true` 提交；writing 直接由受保护 Terra client 发送，control/acceptance/images 只在对应 host capability 已提供时执行。Terra CLI 的只读 `status` 不计费；`verify-api` 与固定只读 `acceptance` 是显式诊断，必须带 `--accept-terra-charges`，且不能替代任务路径或 host acceptance capability。只有实际 response ID、模型、usage 和动作回执可作为成功证据；未就绪、未授权或缺 capability 时报告未完成，不启动订阅回退或改用环境密钥。

## 3. 等到有结果

- Astra 等待所属 Sol、Terra 或明确直派的原执行者。宿主代理用原 agent ID，API 协调用原协调 ID 与键，直派任务用原入口和原执行回执。Sol 在外部模式等待自己派出的原执行者。等待期间的实现、状态处理和验收沿原归属。
- 有明确任务预算、无需提前取 ID 或中途介入，且已核实宿主、客户端及服务的实际单次超时覆盖预算和启动收尾余量时，Sol 优先用支持阻塞的 `run`。时长本身不能决定改用异步。执行结果返回后由 Sol 验收。
- 需要提前取得 ID、途中观察或取消，或者实际工具超时不足或未知时，用受支持的 `start` 和 `wait`。已有 `start` 任务继续用原 ID 等待。传统 DSH、根池、官方 ACP 入口和 API 协调的单次 `waitMs` 上限为 `60000`，省略时为 `25000`。宿主允许时显式传 `60000`，较短限制内留通信余量并说明一次。WorkBuddy 按实际工具等待；API Terra 按其客户端/CLI 的实际同步边界等待，不套用 DSH 的等待上限。
- 正常 `running` 且无须决策时直接续等，每项任务保持一个在途 wait。等待窗口届满仍沿用原截止预算。出现完成、失败、超时、阻塞、审批请求、实质里程碑或用户询问时及时处理，遵守更高优先级的更新要求。同步阻塞中的 Sol 与外部 Harness 各按其实际可用机制工作。

## 4. 验收、恢复与交接

### Astra 接收结果

- 收到原 Sol 或 Terra 的明确完成回报，Astra 据此汇报或推进已授权的下一阶段。API 一般协调的完成确认来自 Sol 验收后返回的 `status: "completed"`。直派 DSF、Gemini 或 Claude 时，Astra 依据原执行回执和任务证据验收。汇报注明结果与检查归属。
- `running` 沿原入口续等。失败、超时、取消、阻塞或结果未知按实际状态处理。工具调用成功、下游进程退出或 agent 停止本身只说明该调用或进程的状态。
- 回报与已知任务或终态明显矛盾时，先请原接手者说明。常规继续、修复和测试沿原归属。用户明确要求的只读调度审计和紧急停止按 AGENTS 的例外处理。

### 接手者验收和恢复

- Sol 依据原验收条件核对实际变更、命令与退出码及结果。DSH 的 `completed` 需要退出码 0 和 `final.reason.kind=completed`，业务验收还需任务证据。验证不足时，Sol 将必要修订交回原执行者。A 模式由 Sol 自审。可在原范围解决的事项由 Sol 推进。收尾时向 Astra 明确报告完成结论，或报告具体阻塞、待决事项和已完成的部分。
- Terra 负责核对实际模型、工具与结果，向 Astra 报告完成或阻塞。纯写作以实际返回文本为结果。动作任务以本地动作回执或调用记录为证据。限定范围 CUA 未关闭时报告未完成。关闭时确认未影响无关工作。API Terra 另保留真实 Responses 回执、动作回执和 usage。
- 接手者按任务范围分别记录源码或规则验证、目标机的结构检查、实际宿主工具与代理就绪，以及获准的真实调用。普通 PowerShell 的代理状态只覆盖该 Windows 调用身份，API 计费验收以真实 Responses 回执及账单为准。
- 各层保留其所属任务的最小调用证据。订阅来源记录真实模型代理 ID、宿主模型/档位和实际 MCP 调用归属，API 记录协调及 Responses 回执。执行层保留任务 ID、根或实例、原键、实际后端和终态。宿主调用记录证明发起方，配置和报价目录分别作为路由及准入证据，实际计费查账单。
- Sol、Terra 和 Luna API 共用同一 Windows 项目、broker 和每小时配额。新装为 100，缺少 `requests_per_hour` 的旧策略为 24，已有显式值（如 96）保留，高于 100 的值不降低。只有用户授权并显式运行受保护升级才把低于 100 的值提高到 100。升级沿用原滚动记录。
- 结果未知、找不到任务或发生断连时，各层沿自己交接的原入口核实回执和归属，由原执行所有者核实下游进程。取消按授权交给原所有者并核对终态。保留锁和原进程，未核实旧任务前避免相冲突的新派单。
- 发现旧任务的实际派发者违反当时的路径时，保留有效成果和原环境，按原协调者及回执恢复。交接实际任务 ID、原键、cwd、范围和带时间的状态。访问和控制权以实际入口为准，无法接续时保留原任务并报告限制。用户明确指定的直派按其独立路径验收。
