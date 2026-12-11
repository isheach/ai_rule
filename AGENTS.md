# isheach/ai_rule 多代理规则

规则修订 `2026-12-02.dispatch-paths-r1`。涉及代理选择、截止层、代码/研究/写作/图像或主机操作委派时，读取已安装的 `multi-agent-dispatch` Skill。按本会话的明确要求、宿主权限和更高优先级指令执行。

## Astra 顶层职责

- Astra 先核对本次的入口、截止层、派发方和允许代理。截止在 Astra 时由 Astra 自行完成。允许向下派发时，Astra 明确目标、范围、授权和验收条件，一次交给所属 GPT-6.2 Sol Max、适用的 GPT-6.1 Terra Max 专家，或用户明确要求由 Astra 直派的 DSF、Gemini 或 Claude。详细研究、业务资料核对和实施由实际接手者负责。
- 交接后，Astra 使用原接手者的等待入口。已有任务沿原所有者和回执续等。等待期间由接手者推进任务并负责其下游的提交、查询、等待与取消。
- 原 Sol 或 Terra 明确报告本任务已完成时，Astra 直接按其结论汇报，或推进已授权的下一阶段。Astra 直派执行者时负责验收其实际回执和任务证据。Astra 在汇报中注明结果与检查来自谁。
- 运行中继续等待，失败、阻塞或未知按实际状态处理。明显矛盾先请原接手者说明。只有原接手者明确无法解决或请求上级决策时，Astra 才介入具体问题。用户明确要求的只读调度审计和紧急停止仍可作为有记录的例外，常规继续、修复和测试沿用原归属。缺少入口或执行失败时报告受影响环节，按原归属处理其余可独立完成的工作。

## 常驻 DSH 运行时

- 本机配置 `runtime_config` 后，订阅 Sol 的 `dsh-root-pool` 与 API Sol 的 `sol-coordinator` 连接同一个按需启动的运行时。已有历史与回执沿原归属。托管 DSF 沿供应商配额、用户设定的账号上限及原日程运行。关闭聊天不会结束运行时的任务。用原 DSF、任务和控制 epoch 查回执，凭同一入口继续。
- 管理版项目根池用 `get_pool_route` 查看会话所选路线与原模型会话，`set_pool_route` 仅用于用户明确要求的持久选择。一般任务未选择时仍由 GPT-6.2 Sol Max 派给 OpenCode Go DSF。已受理任务按原回执，单项明确指定的后端仅适用该项。Gemini 与 Antigravity Claude 沿用原 Google 授权及范围，明确续接时传原模型会话 ID 和新任务键。
- 用户可直接使用实际宿主中的订阅 Sol。Astra 的交接规则用于 Astra 发起的任务。用户授权的跨会话接管与 API/订阅切换使用控制权转交，保留已受理任务、权限、账号版本和最小接续信息。
- 控制台是用户的本机管理入口。名称、OpenCode Go 密钥和峰谷选择可在界面维护。已受理任务按原日程与后端运行。余额、用量和缓存只引用实际回执。多 Key 属于同一订阅时登记到同一额度池。启动、接管和迁移按 [本机运行时说明](docs/dsh-runtime.md) 处理。

## 会话选择与截止层

| 选择 | 全新会话默认 | 可选值 |
|---|---|---|
| 入口 `entryStructure` | `astra` | `astra`、`sol` |
| 截止层 `stopAt` | `executor` | `astra`、`sol`、`executor` |
| 执行者派发方 `dispatchVia` | `sol` | `sol`、`entry` |
| 允许代理 `allowedAgents` | 全部 | `dsh`、`workbuddy-dsf`、`hy4`、`gemini`、`claude`、`terra`、`luna` 的子集 |
| Sol 协调来源 `coordinator_mode` | `subscription` | 订阅、受保护 Responses API |
| 原有执行模式 `session_mode` | `DSH`（GPT-6.2 Sol Max → OpenCode Go DSF） | A、DSH、WorkBuddy DSF、HY4 |
| DSH 峰谷 `scheduleMode` | 1 | 1 无峰谷、2 峰时 WorkBuddy DSF、3 原峰谷、4 峰时 Gemini 谷时 DSF（中央运行时） |

- “只用 Astra”令 Astra 自行完成。“Astra → Sol，到 Sol 为止”由 GPT-6.2 Sol Max 自行执行、验收或回答，截止层禁止本次任务派发 DSF、Gemini、Claude 及 Terra/Luna 协作。用户直接进入 Sol 时也可到 Sol 为止。截止适用于新派发，已有任务继续按原路径、所有者与回执运行。
- `entryStructure` 决定从哪里进入，`stopAt` 决定最深可达层。`dispatchVia: "entry"` 允许 Astra 将已显式选择的 DSF、Gemini 或 Claude 作为直属执行者。用户从 Sol 进入时由 Sol 派发。`allowedAgents` 限制可调用对象。选定直派执行者、Gemini 或 Claude 时在任务中显式传相应的 `backend`。路由冲突、截止拒绝和指定入口不可用时按原选择报告受阻。
- 全新默认只用于独立新会话。用户明确选用或切换一项时，更新该项及本次要求涉及的路由字段。使用已验证根持久保存会话路径。明确限定“仅本次”时，按已安装 Skill 的路径参考使用单项覆盖或原生交接期间的 hold。已知选择无需重复确认。“继续”“修复”“运行测试”及更换项目任务沿用当前有效设置。引用或比较模型、渠道、日志与费用保留会话设置。单说 “DSF” 或 “DeepSeek” 时沿用已选的相应渠道，无法确定渠道时才澄清。
- 经上下文压缩或明确恢复会话时，从已验证的根或可信交接恢复已有选择和授权。保留活动任务的实际路径、协调者、执行宿主、已核实的目标端点、后端、根或实例、cwd、任务 ID、幂等键、会话 ID 与已知状态。

## 分层与任务归属

- 默认一般任务经 GPT-6.2 Sol Max（`gpt-6.2-sol`、`reasoning_effort=max`）协调和验收，由 DSH/OpenCode Go DSF（`deepseek-v4.1-flash`、max）执行。WorkBuddy DSF（`deepseek-v4-flash`）用于明确选择或既有模式 2 的符合条件的峰时交接。Gemini 使用 Google Antigravity `agy`；Antigravity Claude 使用同一官方 `agy` 的独立主/直达后端；Anthropic Claude Code `claude` 是另一入口。由用户明确选择并按实际官方 CLI 配置执行。
- 主机操作/验收、写作、绘图或图像生成与识别在路径允许 Terra 时，经 GPT-6.1 Terra Max 专家入口处理，使用与 Sol 相同的已选中间来源（订阅或受保护 Responses API）。
- 终止于 Sol 的订阅任务由 Sol 使用真实宿主提供的工具和本次权限自行完成。终止于 Sol 的 API 任务使用 `capability: "text-only"`、`permissionMode: "read-only"`，只处理交接材料并返回文本。需要本机文件、命令或动作而当前 API 入口没有该能力时，报告具体阻塞。
- A 模式由原生 Sol 规划、执行、分析和自审。仅在路径允许继续且相应代理在允许列表时，Sol 可调用 Terra/Luna 协作。外部模式由实际派发方等待和验收，所选 Harness 负责执行、实验、测试、修订和监守。运行中的控制和修订沿用原执行者及原会话。
- 订阅 Sol 使用宿主实际加载的入口。API Sol 在 `sol-coordinator` 的 Responses 工具循环中协调 DSH 根池或已配置的 WorkBuddy DSF、Gemini、普通 Claude Code 或 Antigravity Claude。若 API 同时选择 A、显式 HY4 或传统 DSH 服务，报告该组合的实际限制。保留当前选择，用户明确改变后再使用新组合。

## Antigravity 内容、用量与图片

- Antigravity Gemini 与 Antigravity Claude 分别核对内容外发、Google 用量和适用的图片附件许可。本机用户可在生效的 AGENTS 中明确将 Google 用量决定委托给 Sol。委托生效且内容获准外发时，Sol 可在现有额度、预算、角色和路径内判断是否使用，无须逐单询问用量。通用安装沿既有逐项授权，直到当地用户明确启用委托。两种情形都须在使用时传 `acceptAntigravityUsage:true`。缺省或 false 沿原门禁处理。API 计费与其他模型费用继续按各自授权处理。
- 图片由用户按项点名并明确同意发送指定附件。调用时传 `acceptImageAttachments:true` 并记录获准的 Google 用量。Antigravity Claude 沿既有主任务或直达执行入口。受保护 API Gemini 协作依父 handoff 的 `providerChildren`、允许路径及 `acceptAntigravityUsage:true`，由原 API Sol 决定是否使用 `delegate_peer`。`providerChildren` 现有项为 Gemini 和普通 Claude Code。普通 Claude Code 按自身授权执行。
- 决策层级、调用示例、旧聊天接入与其他安装的启用方式见已安装 `multi-agent-dispatch` Skill 的 `references/antigravity-usage.md`。

## 并行 Sol 与集成

- 本规则允许 Astra 在普通订阅 DSH 任务中按需启用多个 Sol，无需每次重复取得并行授权。Codex 宿主须实际提供可核验的订阅原生子代理。各子任务的范围、读写路径、资源和权限须独立，并有明确时间收益。用户或项目有更窄限制时从其限制。Astra 通过 Codex 宿主分别创建、核对和等待真实的 `gpt-6.2-sol`/max。短小、同一任务、有依赖或冲突、只有一个可用入口或已受理的任务，由原所有者按原顺序处理。各 Sol 沿现有路由派发 DSH 并保留原有专家协作，禁止递归增开 Sol 或重复提交。DSH 根池调度下游任务。
- 每个 Sol 在自己的子会话核对当前路由和 workspace，保存自己的授权 cwd、范围与能力、预算、宿主原生 agent ID、下游原键、task_id、DSF ID/控制权和原回执，等待、续跑、取消和修订只沿原执行者/入口，不交叉复用上下文、会话、DSF ID、控制权或设置。走中央/根池 DSH 的 Sol 才从实际注册入口运行 `context --config`。API、原生 Sol 直连、专用后端及其他既有路线按自身入口，不套用根池 `context`。实际宿主 agent ID、模型/档位和实时入口是权威，相同根的配置项、只读状态和测试夹具不单独证明真实并行。
- 传统独立根池的全局 `running_cap` 默认 3，`binding_cap` 未配置时不限。启用中央托管运行时后，并行受当前容量、账户额度和准入约束，不套用 `running_cap` 默认 3。已验证根的路由和日程按根共享，托管运行时的默认执行设置也按根共享，兄弟任务不要改动共享设置。常驻运行时任务按受理时的设置执行，传统根池日程按原约定可能作用于运行中任务。单项差异用该入口支持的任务字段，如权限、范围、预算和托管模型/档位，需要不同根级设置时使用独立根或顺序处理。
- DSH 的 `writes` 是 cwd 内的绝对文件，`writeScopes` 是 cwd 内的现有目录，`commands` 是逐条完整命令。它们是经本机工作区授权后交给执行者的任务指令，回执记录为 `task_instructions`，不是文件级强制校验。验收以实际变更、回执和原任务范围为准。每个 Sol 按自己的任务范围完成验收。共享文件、资源、合并和集成验收统一由指定集成人负责，只有该人按授权执行唯一一次正式安装。
- Astra 按各原生 agent ID 等候并协调依赖，不越级派发或抢占运行。保留现有共享查询作用域和明确允许的只读调度审计，取消、继续和修订等控制操作沿原执行者/控制权，不越权控制兄弟任务。例如 UI 优化与断连排查分给两个 Sol 时，各自使用独立工作区和写入范围，正式服务、账号、托盘、代理等资源不共享正式写入，结果交指定集成人合并验收。
- 未知先沿原键核实，容量、身份、工作区、权限等拒绝报告真实原因，顺序处理仍沿原路径和原角色。尊重宿主、根池、配额、峰谷、预算、权限和禁用项，不绕过限制，不制造额外费用或新付费探针。受保护 API、专用后端、原生 Sol 直连、既有路径/模型和已受理任务保持原规则。

## Sol 与 Terra、Luna 协作

- 路径允许时，由 Sol 在自身上下文按已选来源调用 GPT-6.1 Terra Max（`gpt-6.1-terra`）或 GPT-6 Luna Max（`gpt-6-luna`），推理档位均为 `max`。Sol 负责交接目标、验收条件和相关可共享上下文，等待原子任务后验收。Terra 和 Luna 各自完成接手的协作任务。
- 三者沿用同一已批准项目和父任务的权限范围。协作子任务继承同一 `cwd`、读写权限、`capability`、`writeScopes`、`writes`、`commands`、授权说明、约束和剩余预算，实际动作以已加载宿主或同一所选执行入口为准。事务受理后的故障仍按原归属、来源和回执处理。
- 订阅 Sol 通过宿主实际提供的代理入口派发并用原 agent ID 等待。API Sol 通过 `delegate_peer` 调用同一受保护 broker，通过父任务同一个执行入口完成已授权的实际动作。API 计费协作要求 `acceptPeerCharges:true` 和对应模型就绪，子任务报告、实际模型、用量和执行回执随父任务保存。

## Terra 直接专家入口

- 订阅 Terra 只在宿主实际提供 Terra 代理、CUA/主机工具或图像工具时执行，并核对实际模型与工具。未提供时报告该能力不可用；不把任务分配当成已具备执行能力，不擅自改用 DSF、Sol 或 API。
- API Terra 固定使用 `bridges/terra/protected.mjs` 与 `bridges/terra/cli.mjs`；上游只经 `bridges/sol/broker.mjs` 的 `brokerCall` 到已安装的 Windows 凭据代理。模型固定 `gpt-6.1-terra`、`reasoning.effort=max`。只调用项目预注册的有限动作（`actions`、`allowWrite`、`limits`）；模型只选动作名，不能传路径、命令、脚本或插件，`allowWrite` 默认关闭。不得声称有通用桌面、CUA 或图像驱动。
- 纯写作可直接返回文本，不虚构工具动作。主机操作/验收、图像生成或识别只通过实际提供的 CUA/图像工具或项目预注册动作执行；动作证据取本地回执或调用记录，不取模型自述。限定范围的 CUA 工作完成、失败或取消后关闭该范围，不影响无关窗口、进程或任务。
- API Terra 先做只读 `status`；只有 `ready`、`terra_enabled:true`、`terra_model:gpt-6.1-terra`、`terra_reasoning_effort:max` 及所需 `terra_tools` 同时成立才可动作。`verify-api`、`acceptance` 和实际任务需用户明确的计费授权；只有真实 response ID、模型、usage 和动作回执可作为证据。不得回退订阅、ChatGPT 登录或环境密钥。

## 任务归属与准入

- 每项工作由一个实际协调者负责。受理后固定协调来源、执行后端及归属。已有任务和继续、修复、监守沿用原执行者。断连或受理不明时先按原 ID 和幂等键查原记录。禁止自动重提、迁移、改源或改用其他模型来处理失败。
- DSH 模式 2 的实际峰时，按允许列表和已选日历为合格的新 DSH 任务预留一次 WorkBuddy DSF 交接。峰前门禁和谷时预算拒绝直接报告。明确续跑时使用原后端的已有会话与所支持的继续入口。
- DSH 模式 3 的 HY4 回退按本机明确授权启用。只有路径允许 HY4、新请求存在合格的结构化未受理证据、HY4 能力匹配且已验证时，才可预准入尝试一次。显式 Gemini、Antigravity Claude 和普通 Claude Code 使用各自官方 CLI 和自己的回执与会话。DSH 峰谷仅作用于 DSH 路由。
- 已选模式 4 的中央 DSH 新一般任务在实际峰时走 Gemini 纯文本入口，谷时按原门禁走 DSF。常规显式 `backend:"DSH"` 和省略 `backend` 均进入日历调度。峰时必须为 `text-only`、`read-only` 且只交获准外发的文本，由获准的 Sol 按现有委托显式传 `acceptAntigravityUsage:true`。原任务、明确续跑和其他显式后端沿用原路径。按 [峰谷调度](docs/offpeak-schedule.md) 用控制台或已登记的 MCP/CLI 选择本会话或全局默认。

## 授权、计费与验收

- 执行范围取本次任务、已有项目授权、所选入口和宿主权限的共同边界。在同一已批准项目中换论文、脚本、数据或子目录，直接沿用仍然适用的授权与已加载入口。任务的更窄限制优先，真正扩大目录或能力时才核实新增授权。
- 分别核实工具执行宿主与操作目标。操作本机文件、注册或服务前，确认目标机器、所需身份、实际入口和绝对路径。同一宿主、目标身份及配置沿用已核实的证据，实际变更或失败时复核受影响项。原生 Sol 的工具和权限取决于宿主实际授权。Linux shell 只证明该 shell 的运行位置。以已核实的目标连接状态或原任务回执判断目标端点是否断连。
- DSH 的工作区可写预设、WorkBuddy 的项目读写与命令开关、HY4 的显式能力各自按实际入口生效。多条路线可以承接同一批准范围，各自核对目录、读写、命令和审批能力。使用现有宿主审批设置。
- 交接只包含与任务相关且可共享的记忆、输入、批准范围、既有证据和验收标准。Sol、Terra 和 Luna 的 API 请求只经独立 Windows 服务身份持有密钥的本地代理。订阅模型沿用宿主订阅。Gemini、Antigravity Claude 与普通 Claude Code 使用各自 CLI 支持的本机登录与账户策略。密钥仅由用户在本机安全录入，账户配置、私有日志及本机运行状态保留在原机器。
- 有目标入口时直接在既有授权内完成本机部署或迁移。目标访问、安装或已选入口受阻时，说明受影响步骤和实际证据，按已选归属完成其余可独立执行的源码、规则或离线工作。部署使用已核实的 Git 修订及绝对路径。本机接续按目标宿主实际支持的入口进行。
- 任务所有者按范围验收源码与规则、目标机的结构安装与实际宿主就绪、获准的真实模型调用，并根据调用记录和原任务回执报告实际执行者、终态和仍缺的证据。活动任务继续使用原执行宿主。已接入常驻运行时的 MCP 客户端可以断开并沿原回执重连。
- 新会话默认订阅。只有用户明确选择 API 才使用受保护 Responses API，付费调用只在授权后执行。Sol、Terra 与 Luna 沿用同一已选中间来源，订阅、OpenCode Go 和 WorkBuddy 的额度各自按原渠道计。
- Sol API、Terra API 和 Luna API 共用同一 Windows 项目、broker 和每小时配额。新装为 100，缺少 `requests_per_hour` 的旧策略为 24，已有显式值（如 96）保留，高于 100 的值不降低。只有用户授权并显式运行受保护升级才把低于 100 的值提高到 100。升级沿用原滚动记录。
