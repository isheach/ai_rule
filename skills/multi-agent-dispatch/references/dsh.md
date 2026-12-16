<!-- ai-rule-managed: 2026-12-12.executor-handoff -->
# DSH 派发与日程

普通任务由本对话执行。用户点名 OpenCode Go DSF 后可直接使用 DSH。到 Astra 或 Sol 为止的任务直接由该层完成。明确 Astra 直派 DSH 时使用具有已验证上下文的根池。WorkBuddy DSF 用于明确选择或既有模式 2 的合格峰时交接。 [路径字段与示例](dispatch-paths.md)

## 选择入口

桥接器启动 DSH headless，预检查固定配置 `opencode-go / deepseek-v4.1-flash / max`。OpenCode Go 只提供推理服务及额度。DSH 任务由其原生工具循环完成。DSF 可以直接调用 read_image，或在中央入口随单传 imageAttachments、acceptImageAttachments=true 和 purpose=image_recognition。此时使用 OpenCode Go，无需 Google 用量。确认 image_transport.accepted、附件数和实际回答。生图任务若由 DSF 编程绘制，分别标注源码作者和渲染者。不得自动改派。

| 入口 | 适用情况 | 提交和找回 |
|---|---|---|
| `dsh-root-pool` | 订阅 Sol 的首选入口，也用于明确授权的 Astra 直派 DSH | 按 Skill 取得实际调用者的 `context`。用 `run_pool_task` 或 `start_pool_task`。`get/wait/cancel_pool_task` 用原键或归属该根的 `taskId`，引用过期可刷新。 |
| `dsh-opencode-go` 或 `dsh-opencode-go-<name>` | 订阅 Sol 收到明确服务选择，或本机未启用根池 | 首次或环境变化时读 `get_dsh_bridge_status` 的 `instance`、服务名、runtime 及活动任务。只在当前路径允许 DSH 时用 `run/start_dsh_task`。生命周期工具 `get/wait/cancel_dsh_task` 传原 `taskId`。 |
| `sol-coordinator` | API Sol 通过所配根池派发 DSH | Astra 按 Skill 交接，由 API Sol 通过同根派发和验收。收到 `DSF_POOL_REQUIRED` 时使用经验证的根池提交明确的 Astra 直派。 |
| 已明确配置的独立 ACP 组合入口 | 订阅 Sol 使用该入口既有的显式日历及预准入策略 | `run/start_routed_task` 提交，`get_routed_decision` 读决定，`get/wait/cancel_routed_task` 用原键找回受理任务。 |

同根可并发独立任务，每个任务使用自己的键。传统实例各自串行，宿主可区分的不同实例可以并行。宿主无法区分同名工具时，使用支持的服务器作用域、独立 profile 或报告限制。根池已启用但上下文无法核验时，报告具体阻塞。首次、入口变化或异常时查看本机状态，日常续等无需重复探测。

根池调度的并行单位是独立任务，不是 Sol。同一已验证 Astra 根下的多个真实 Sol 子代理可各自提交任务，Sol 的创建和等待由 Codex 宿主原生完成，根池不会自动生成。传统独立根池的全局运行上限 `running_cap` 默认 3，`binding_cap` 未配置时不限。启用中央托管运行时后，并行受当前容量、账户额度和准入约束，不套用 `running_cap` 默认 3。已验证根的路由和日程按根共享，托管运行时的默认执行设置也按根共享，兄弟任务不要改动共享设置。托管运行时任务按受理时的设置执行，传统根池日程按原约定可能作用于运行中任务。需要不同根级设置时使用独立根或顺序处理。

走中央/根池 DSH 的 Sol 才从自己的子会话、用实际注册入口运行 `context --config` 取得根绑定的 `context_ref`。引用默认 5 分钟有效，服务按宿主父链重新核验。该引用是路由上下文，不是认证，也不是另一个 Sol 的 agent ID。API、原生 Sol 直连、专用后端及其他既有路线按自身入口，不套用根池 `context`。任务查询沿用现有根作用域，明确允许的只读调度审计保留。取消、继续和修订等控制操作沿原执行者/控制权。

独立根池要求 `cwd` 位于配置的 `workspace_root` 内，托管运行时会按该根的可信项目和宿主声明再次核验。同一 Astra 根下的多个 Sol 应使用该根已批准工作区（托管运行时为对应可信项目）内的独立 worktree 或子目录，不能把同一配置或两个子目录当成硬隔离。托管运行时下不同可信项目各自需要独立的已验证根/入口。`writes` 是 cwd 内的绝对文件，`writeScopes` 是 cwd 内的现有目录，`commands` 是逐条完整命令。它们随任务书交给 DSH，回执记录 `scope_handling: task_instructions`，不是文件级强制校验。

需要让传统 DSH 服务执行根会话的持久设置和原生 hold 时，在注册中带 `--pool-config` 及同一个根池配置的绝对路径，并在新提交中使用实际宿主签发的根池 `context`。独立注册只能校验本次传入的路径。截止或拒绝后按原路径继续处理。

## 常驻运行时

启用 `runtime_config` 后，原两个 MCP 注册共用同一个按需启动的本机 runtime。保存 `dsf_id`、`task_id`、原键和 `controller_epoch`。继续或取消现有 DSF 时传当前 `controllerEpoch`，继续另用新任务键。根池可在已核验的 Codex 根直接为实际订阅 Sol 签发上下文。跨会话或来源交接使用 `transfer_pool_controller` 或 `transfer_sol_dsf_controller` 和目标的已验证上下文。原正在工作的任务继续执行，查已知 DSF ID 和原回执。详细安装、迁移与本机用户接管见 [常驻运行时](../../../docs/dsh-runtime.md)。

控制台可保存名称、账号和未来任务的模式。日程更新作用于新的受理请求。等待额度的任务保留原账号。已受理任务若仍可能有旧 worker 活动，按原回执核实，随后才重启或改绑定。

## 任务参数和恢复

- 传 `prompt`、已批准的绝对 `cwd`、稳定的 `idempotencyKey`、适用的 `permissionMode` 和任务预算 `timeoutMs`。普通 DSH `timeoutMs` 省略时为 900000，上限 3600000。任务需要更长总时间时可由 Sol 规划有界阶段。
- 普通 DSH 的默认预设为 `workspace-write`。已配置的 `--read-only`、根池 `allow_write: false` 和任务 `permissionMode: "read-only"` 按所选入口生效。根池或 ACP 组合入口收到 `writes`、`writeScopes`、`commands` 时，把它们带入实际 DSH 任务书。在兼容的 WorkBuddy 与 HY4 交接中使用结构化范围。根池和 API Sol 收到非空文件、目录或命令范围且未指定能力时，自动按 `workspace-write` 核对宿主授权。显式只读限制优先。`authorizationNote` 只作可选备注。续跑已有只读 DSF 时，省略权限沿用原限制。DSH 按 cwd、原生权限预设、任务书和宿主边界执行。任务若要求桥逐文件或命令强制校验，报告 DSH 入口的能力限制。
- 新任务由 DSH 生成会话 ID。继续 DSH 会话时使用原回执的 `session_id` 作为 `sessionId`，同 cwd、实例或根池 worker，使用新任务键。原实例仍占用时等待所有者。根池按原会话把请求路由到对应 worker。
- 失联后先找所属根或实例的原回执、锁和进程。传统接口的查询以 task ID 为准。不同实例或非所有者连接不能接管子进程。复制 runtime、拿其他实例的 ID 或清锁重跑会破坏任务归属。

## `scheduleMode` 如何作用

日程作用于到达 DSH 执行层的任务。模式 2 的峰时交接需要路径允许 WorkBuddy DSF，模式 3 的预准入回退需要路径允许 HY4。模式 4 的峰时派发需要路径允许 Gemini。显式选择的 Gemini 和 Claude 使用各自官方 CLI 入口。

| 选项 | 谷时 | 峰前十分钟 | 实际峰时 |
|---|---|---|---|
| 1 无峰谷 | DSH | DSH | DSH |
| 2 峰时 WorkBuddy DSF | 预算通过后用 DSH | 报告门禁拒绝 | 新的独立任务使用 [一次性交接](workbuddy-peak.md) |
| 3 原峰谷 | 预算通过后用 DSH | DSH 门禁，可按 [授权的 HY4 预准入策略](hy4.md#dsh-预准入回退) | DSH 门禁，可按同一预准入策略 |
| 4 峰时 Gemini、谷时 DSF | 预算通过后用 DSH | DSH 门禁 | 已授权的 Gemini 纯文本 |

模式 2、3 和 4 使用注册或内置日历。内置峰时是工作日 UTC+8 09:00–12:00、14:00–18:00。DSH 谷时按任务预算加 60 秒检查。模式 2 的预算拒绝保持原状态，模式 3 按同一 HY4 规则判断是否有符合条件的预准入拒绝。在运行中遇峰时由 DSH 所有者应用硬停，`schedule_stopped` 是原任务终态。模式 4 已受理的 Gemini 沿原回执完成。

- “关闭峰谷”选择 1，“开启峰谷”或“按原峰谷”选择 3。旧布尔选项 `false` 和 `true` 对应 1 和 3。每次只传当前 schema 支持的一种参数。
- 根池用 `set_pool_schedule` 持久化已验证根的 `scheduleMode`，用 `get_pool_status` 查有效状态。API 路径用 `set_sol_schedule` 与 `get_sol_schedule` 操作所配根池。传统根池将更新应用于同根的运行中 DSH。常驻运行时按已受理时的日程完成原任务。
- 模式 4 只在中央运行时和已配置的严格文本 Gemini 入口可用时可选。明确授权使用调度模式的新任务才按日历调度。点名 OpenCode Go DSF 时传 `model:"deepseek-v4.1-flash"`，峰时受阻会直接报告。峰时自动派给 Gemini 的任务须为 `text-only`，只传获准的文字。纯文本请求继承的项目写权限自动收窄为 `read-only`。文件、命令和图片请求不能转为峰时文本任务。获准的协调者 按现有用量委托和内容外发权限传 `acceptAntigravityUsage:true`。受保护 Sol 保留原 API 计费授权。工具工作按合格谷时提交。
- D 控制台的会话行点「峰谷」选模式 4 后「保存」。顶栏「全局峰谷」为继承全局的会话设默认。若旧 MCP 尚未加载新枚举，可用控制台，或从当前聊天的登记配置运行 `bridges/pool/exec.mjs --config <配置路径>`，从标准输入传 `{"action":"set-schedule","scheduleMode":4}`，用 `{"action":"status"}` 读回。
- 传统入口把选择保存在会话，提交传 `scheduleMode`，用 `set_dsh_task_schedule` 和原 `taskId` 更新该会话仍在运行的任务。用 `get_dsh_schedule_status` 查看活动或预览指定模式。旧提交参数是 `scheduleEnabled`，更新参数是 `enabled`。
- 独立 ACP 组合入口的 DSH 派发要求显式配置日历，使用原峰谷准入。独立传统 DSH 服务按已加载工具执行，其本身没有 HY4 适配器。
