<!-- ai-rule-managed: 2026-12-02.dispatch-paths-r1 -->
# 调度路径与官方 CLI 执行者

- [路径字段](#路径字段)
- [会话设置与仅本次覆盖](#会话设置与仅本次覆盖)
- [接口与例子](#接口与例子)
- [配置官方 CLI](#配置官方-cli)
- [回执与恢复](#回执与恢复)

## 路径字段

| 字段 | 默认 | 作用 |
|---|---|---|
| `entryStructure` | `astra` | `astra` 从 Astra 进入，`sol` 从实际 Sol 宿主或其已选 API 来源进入。`sol` 入口配 `stopAt: "astra"` 会被拒绝。 |
| `stopAt` | `executor` | `astra` 由 Astra 完成，`sol` 由 Sol 完成，`executor` 允许符合路径的执行者。截止在 Sol 或 Astra 时没有执行层，`purpose` 仍可描述任务，显式指定已截断的后端会被拒绝。 |
| `dispatchVia` | `sol` | 一般执行任务的派发方。`entry` 从 Astra 入口直派时由 Astra 承担验收。Sol 入口仍由 Sol 派发。专家任务沿适用的 Terra 专家入口。 |
| `allowedAgents` | 全部 | `dsh`、`workbuddy-dsf`、`hy4`、`gemini`、`claude`、`terra`、`luna` 的无重复子集。空列表可与截止层搭配。到执行层后，未获准的目标会被拒绝。 |
| `backend` | 一般任务为 `DSH`，专家任务为 `Terra` | 选定本次执行者。显式用 `Gemini`、`Antigravity Claude` 或 `Claude`（普通 Claude Code）时传完整显示名。允许列表负责准入，派发时仍按选定后端传值。 |

截止约束优先于默认执行路由、专家路由和 Terra/Luna 协作。DSH 的峰谷、WorkBuddy DSF 交接和既有 HY4 预准入只在 DSH 路由及允许列表内生效。已显式选择的 Gemini、Antigravity Claude 或普通 Claude Code 使用各自入口。路径拒绝或所选入口不可用时报告具体代码与入口，保留本次选择。

新的托管订阅派发由根池和常驻运行时核对同一宿主上下文。`dispatch_caller` 记录实际证据。Codex 回合元数据确认 `gpt-6.2-sol` 和 `max` 时，可信的 Sol 根或 Astra 的直属 Sol 可以按所选路径派发。旧宿主只有直属父链证据时仍可沿原兼容路径派发，回执记录 `role: "unverified"`。明确的 Sol 根入口需要实际型号和档位证据。显式 Astra 直派使用已验证的根权限；已核实属于其他角色的调用者须使用各自授权路径。

## 会话设置与仅本次覆盖

- 使用同一根池的 `dsh-root-pool` 与 `sol-coordinator` 共用经验证的根会话路径。调用 `get_dispatch_path({context})` 核对 `dispatch_path`、`path_source` 与 `hold_id`。`context` 为各服务实际宿主签发的引用，取得方法见 [Skill](../SKILL.md#获取根会话上下文)。
- 用户明确选择“本会话以后”时，由已验证的根调用 `set_dispatch_path`。例如传 `{"context":"<root-context-ref>","entryStructure":"astra","stopAt":"sol"}`，其余已保存的路径字段保留。要恢复默认链路，可显式设 `entryStructure: "astra"`、`stopAt: "executor"`、`dispatchVia: "sol"`，并恢复该链实际所需的允许列表与选定后端。
- 单项 MCP 提交从根直接带本次路径字段。使用现有原生 Sol agent 入口时，由已验证的根在派发前调用 `hold_dispatch_path`。例如传 `{"context":"<root-context-ref>","holdId":"audit-20261202-1","entryStructure":"astra","stopAt":"sol"}`。交接中写明有效路径，Sol 使用自己的宿主工具执行。由根等待该任务终态后调用 `release_dispatch_path`，传根自己的有效 `context` 和原 `holdId`。
- hold 生效期间约束同根的所有新派发。放行后恢复该根已保存的路径。若断连，先以实际原 agent ID 或任务回执核对原任务，再由根处理原 hold。子线程沿用有效路径；由实际根处理用户明确要求的更新或放行。已经受理的任务仍沿原回执与原路径继续。

已配置 `sol-coordinator` 的宿主也可在实际根会话 shell 中使用 CLI。将 `$solConfig` 设为当前注册的绝对配置路径。持久和一次性设置是两种操作，按用户要求选用。

```powershell
node bridges/sol/cli.mjs dispatch-path-status --config $solConfig
node bridges/sol/cli.mjs set-dispatch-path --config $solConfig --entry-structure astra --stop-at sol
```

原生一次性交接可用 `hold-dispatch-path --config $solConfig --hold-id audit-20261202-1 --entry-structure astra --stop-at sol`，终态后用 `release-dispatch-path --config $solConfig --hold-id audit-20261202-1`。旧入口设置 `entry-structure-status` 和 `set-entry-structure` 仍可用于只读或仅更新入口。

## 接口与例子

在仓库根执行只读解析。这些命令只验证输入与计划，无需登录或运行模型。

```powershell
node bridges/dispatch/cli.mjs resolve --entry-structure astra --stop-at sol
node bridges/dispatch/cli.mjs resolve --entry-structure astra --stop-at executor --dispatch-via entry --backend gemini
node bridges/dispatch/cli.mjs resolve --entry-structure sol --stop-at executor --dispatch-via sol --backend claude
```

依次核对 `executor: null`、`executor_parent: "astra"` 及 `executor_parent: "sol"`。CLI 兼容后端小写别名，`--allowed-agents` 接受逗号分隔的代理标识。MCP 的 `resolve_layer_dispatch` 使用显示名，可传同样的路径字段并按经验证的根得到有效计划。直接 Sol 需要实际的 Sol 入口。订阅宿主适配器使用 `nativeDirectSol.coordinate`，调用证据由宿主返回实际 agent ID、模型与推理档位。`sol-coordinator` 对已核实为 Astra 的调用者要求由实际 Sol 承接直接 Sol 路径。

在 `dsh-root-pool` 的 `run_pool_task` 提交明确的 Astra → Gemini 任务。`start_pool_task` 接受同样参数。示例使用 `text-only`。

```json
{
  "context": "<root-pool context_ref>",
  "idempotencyKey": "gemini-summary-20261202-1",
  "prompt": "把以下输入换写成三句摘要。输入为已交接材料。",
  "cwd": "<absolute approved project directory>",
  "permissionMode": "read-only",
  "capability": "text-only",
  "backend": "Gemini",
  "acceptAntigravityUsage": true,
  "entryStructure": "astra",
  "stopAt": "executor",
  "dispatchVia": "entry"
}
```

`acceptAntigravityUsage` 只用于 Antigravity 路由。仅在本机有效 AGENTS 已作用量委托或用户对该项明确同意 Google 用量，且任务内容允许外发时传 true；缺省或 false 按原门禁拒绝，不得悄悄改 true。同一根池可用 `backend: "Antigravity Claude"` 作为明确的主/直达/执行后端；它不是 `providerChildren` 的 peer。普通 Claude Code 使用 `backend: "Claude"`，是另一入口。

同一根池用 `backend: "DSH"` 直派 DSH。若只允许 OpenCode Go DSF，添加 `allowedAgents: ["dsh"]`。受管根池可直接接 WorkBuddy DSF，传统根池交由已加载的 WorkBuddy 入口。`sol-coordinator` 对 Astra 直派 DSF 返回 `DSF_POOL_REQUIRED`，使用该根的原池或已核实的 WorkBuddy 入口。明确让订阅 Sol 派 Gemini、Antigravity Claude 或普通 Claude Code 时，由实际 Sol 使用自己的宿主 `context` 向根池提交，路径的派发方为 `sol`。由受保护 API Sol 派发时，在 `start/run_sol_coordination` 提交 `coordinatorMode: "api"`、选定 `backend` 及 `dispatchVia: "sol"`，由 Sol 实际调用执行者并验收。

API Sol 还可在主执行后端之外派发获准的独立子任务。在父 handoff 显式传 `providerChildren: ["gemini", "claude"]` 中获准的成员，并确保 `stopAt: "executor"` 与 `allowedAgents` 允许这些成员。`providerChildren` 只接受 `gemini` 和普通 `claude`，不含 `peer:"antigravity"` 或 Antigravity Claude peer。Gemini 子任务还须父 handoff 显式 `acceptAntigravityUsage:true` 且已有 Google 用量授权；缺省或 false 时不进入候选，显式 false 优先。Sol 用 `delegate_peer({peer, goal, acceptance, contextSummary})` 调用。子任务继承父任务的 cwd、权限、范围和剩余预算。`peer_results[].steps[].receipt` 保存实际子会话和结果，provider 的 usage 与 OpenAI Responses 用量各自记录。主任务继续由原 Sol 负责，未完或结果未知的原任务沿各自回执处理。

已获授权的 API Sol 到 Sol 为止示例。向 `run_sol_coordination` 或 `start_sol_coordination` 提交下面的 handoff。该入口需要实际 `sol-coordinator` 上下文和本机受保护 broker；目前只接受从交接材料出发的文本任务。

```json
{
  "context": "<sol-coordinator context_ref>",
  "idempotencyKey": "sol-summary-20261202-1",
  "coordinatorMode": "api",
  "entryStructure": "astra",
  "stopAt": "sol",
  "goal": "用两句话概括已给材料。",
  "contextSummary": "材料。发布延期三天，依赖方已收到通知。",
  "cwd": "<absolute approved project directory>",
  "permissionMode": "read-only",
  "capability": "text-only",
  "acceptance": "明确延期和通知状态。"
}
```

截止为 `astra` 时宿主自行完成。`sol-coordinator` 的 Astra → Gemini、Antigravity Claude 或普通 Claude Code 直派也使用协调 handoff 字段，通过 `dispatchVia: "entry"` 进入配置的官方 CLI，Astra 用其返回的协调记录找到实际执行回执。`start` 后用原键及 `taskId` 查询、等待或取消。可选 handoff 字段还包括 `purpose`、`constraints`、`authorizationNote`、`timeoutMs`、`writes`、`writeScopes`、`commands`、`acceptTerraCharges`、`acceptPeerCharges`、`acceptAntigravityUsage` 和符合入口的 `model`、`sessionId`。

## 配置官方 CLI

在实际运行 `dsh-root-pool`/`sol-coordinator` 的目标机和普通用户账户上安装官方 Antigravity CLI 或 Claude Code，按所选账户使用厂商自己的登录流程。Google 的 FAQ 允许其他 harness 将未经修改的 `agy -p` 作为工具或子代理调用。普通 Claude Code 则在未经修改的官方 CLI 中使用用户本人登录。凭据留在各自官方入口，桥接进程通过实际 CLI 执行任务。 [Antigravity FAQ](https://antigravity.google/docs/faq) · [Antigravity headless](https://antigravity.google/docs/cli/headless/) · [Claude Code headless](https://code.claude.com/docs/en/headless) · [Claude Code 账户与凭据](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)

将所需条目合并到 `pool_config` 指向的本机根池 JSON 的顶层。订阅根池、API Sol 与常驻运行时使用同一份根池配置时由该文件统一提供。修改配置后待受影响调用取得终态，再按实际宿主或运行时管理入口加载。以下示例启用两项只读工作者，按实际安装路径替换占位符。

```json
{
  "providers": {
    "gemini": {
      "enabled": true,
      "executable": "C:\\Tools\\Antigravity\\agy.exe",
      "capabilities": {"readOnly": true, "workspaceWrite": false}
    },
    "claude": {
      "enabled": true,
      "executable": "C:\\Tools\\Claude\\claude.exe",
      "capabilities": {"readOnly": true, "workspaceWrite": false}
    }
  }
}
```

- `executable` 可省略，由执行宿主在可信的绝对 PATH 目录中定位官方程序。在 Windows 上使用官方 `.exe`。可选 `version` 固定实际 CLI 的准确版本，`model` 固定该 CLI 识别的模型标识。先在实际目标机核对 `agy --version` 或 `claude --version`，桥当前要求至少分别为 `1.5.14`、`2.1.314`。版本、登录和实际模型调用分别验收。
- Gemini 需要将源码 `bridges/provider/antigravity/` 中各 `ai-rule-worker-*.md` 按原内容安装到 `~/.gemini/config/agents/` 或目标项目的 `.agents/agents/`。使用实际项目和对应账户让 `agy agents` 确认发现。保持该执行 profile 与桥配套，运行时会检查 profile 和影响工具边界的本机设置。 [官方代理发现](https://antigravity.google/docs/cli/commands/agents)
- `text-only` 只提交明确提供的材料。`workspace-read` 按宿主允许的工作区查阅。`workspace-write` 需要实际项目授权、根池 `allow_write` 与对应 `workspaceWrite`。普通 Claude Code 的范围写入可传 `writes` 或 `writeScopes`，命令需额外启用 `capabilities.commands` 并在任务的 `commands` 列出已获准的完整命令。普通 Claude Code 按原生命令及编辑前钩子核对批准范围，命令的实际执行权限沿用宿主边界。Gemini 目前支持已批准 cwd 的访问，要求 `writes`、`writeScopes` 或 `commands` 的请求会在派发前返回 `PROVIDER_SCOPE_UNSUPPORTED`。
- 本机已核实的 Antigravity 双路径保持 `requireUsageConsent:true` 与 `strictTextOnly:true`；不要为了让某个任务通过而改成 false。`antigravity-claude` 是独立 provider 条目和直接后端；`providerChildren` 仍只有 `gemini` 和普通 `claude`，不含 `peer:"antigravity"` 或 Antigravity Claude peer。
- 用实际账户和已批准的简单文本任务核对返回的后端、会话、模型和终态。源码、只读解析和 mock 结果用于验证接口，目标 Windows 机的安装、登录和真实使用以本机回执为准。

如果本机应用过旧实验配置，`sol-coordinator` 的 `get_sol_coordinator_mode` 可用 `legacy_antigravity: "ANTIGRAVITY_LEGACY_PROFILE_REQUIRED"` 标识旧 `antigravity` 对象。原 JSON 与回执可保留，旧 Gemini API key/企业 ADC 配置不传给新子进程。迁移原文本权限时，在根池 JSON 中配置 `providers.gemini`，并设置 `capabilities: {"readOnly": false, "workspaceWrite": false}`。在官方 CLI 内完成适用的本机登录。已有 `entryStructure` 从原 Sol 状态读取。独立且未接常驻运行时的根池需要识别旧入口设置时，可配置 `legacy_sol_state_dir` 指向旧 Sol `state_dir` 的绝对路径。 [协调器迁移](../../../docs/sol-coordinator.md#迁移现有机器)

## 回执与恢复

- Astra 直派时由 Astra 使用原执行入口验收，Sol 派发时由 Sol 验收。Gemini、Antigravity Claude 和普通 Claude Code 在根池使用 `get_pool_task`、`wait_pool_task` 或 `cancel_pool_task`，传原 `idempotencyKey` 或该根的原 `taskId` 与当前有效 `context`。由 `sol-coordinator` 提交时，使用原协调 ID 与键查询其实际执行回执。
- 记录实际 `backend`、`task_id`、`session_id`、`status`、`admission_state`、可得的 `returned_model`、`usage`、退出结果及业务证据。用 `usage_unknown` 保留用量不确定性。普通 Claude Code 提供时可保留 `estimated_cost_usd` 或 `cumulative_estimated_cost_usd` 供参考。配置中的模型和本地版本是配置或就绪证据，实际返回模型用原回执确认，计费以对应账户为准。
- 明确继续已完成的 provider 会话时，沿用原后端、根、cwd 和权限，将该会话的真实 `session_id` 作为 `sessionId`，为新工作的提交使用新 `idempotencyKey`。桥会使用 AGY `--conversation` 或 Claude Code `--resume`。已在运行或受理不明的调用先查原回执，沿原归属恢复。 [Antigravity 会话](https://antigravity.google/docs/cli/headless/#continue-a-conversation) · [Claude Code 会话](https://code.claude.com/docs/en/headless)
