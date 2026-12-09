# DSH 根会话池

`dsh-root-pool` 是可选 stdio 服务。它用已验证的宿主会话根分配本机 DSH worker，同一已验证根下的一个或多个真实 Sol 子代理可各自并发派发独立任务。Sol 的创建和等待仍由 Codex 宿主原生完成，根池只调度任务。它也为根会话保存调度路径，接受符合路径的明确 Astra 直派，以及配置后的官方 Gemini 或 Claude CLI 任务。注册并加载后按所选路径使用对应工具。 [DSH 入口选择](../skills/multi-agent-dispatch/references/dsh.md#选择入口) · [路径和官方 CLI](../skills/multi-agent-dispatch/references/dispatch-paths.md)

根池调度的是任务，不创建 Sol。同一 Astra 根下的多个真实 Sol 各自从自己的子会话取得根绑定的 `context`，共享该根的路由和日程，托管运行时还共享默认执行设置。传统根池的日程更新可能作用于同根运行中任务，托管运行时按受理时的设置执行。任务 ID、幂等键、下游控制权和回执分别保留。兄弟任务不要改动共享设置，需要不同根级设置时使用独立根或顺序处理。保留现有共享查询作用域和明确允许的只读调度审计，取消、继续和修订等控制操作沿原执行者/控制权。

## 本机配置和注册

1. 复制 [根池模板](../config/root-pool.example.json) 为本机 JSON，替换所有绝对路径。`workspace_root` 是已批准的项目目录。保留实际写入上限，设置 `allow_write: false` 可使服务只读。只有已明确批准 HY4 回退时才同时配置 `hy4_manifest` 和 `fallback_authorization_ref`。 [HY4 授权](hy4-fallback.md)
2. 备份当前 Codex 配置，在现有 MCP 项中添加一份对应本机绝对路径的注册。
3. 待使用相关入口的任务安全结束后，按宿主支持的方式加载。由真实 Sol 验证工具与当前根，读取 `get_pool_status` 的有效状态。

```toml
[mcp_servers.dsh-root-pool]
command = "C:\\Program Files\\nodejs\\node.exe"
args = [
  "C:\\Users\\YOUR_USER\\ai_rule\\bridges\\pool\\server.mjs",
  "--config",
  "C:\\Users\\YOUR_USER\\ai_rule-state\\root-pool.local.json"
]
startup_timeout_sec = 20
tool_timeout_sec = 3700
```

`tool_timeout_sec` 使用实际宿主支持的值。普通 DSH 的可写预设可由任务 `read-only`、配置 `allow_write: false` 或注册 `--read-only` 收窄。相关标准注册满足工作区及权限条件时，API 协调器可使用同一根池。 [API 安装](sol-coordinator.md#windows-安装)

## 根身份与生命周期

Sol 在自己的宿主 shell 从已注册入口获取短期 opaque `context_ref`，客户端用 `context` 传入。辅助程序读取实际 `CODEX_THREAD_ID` 和 rollout 首行 `session_meta`，沿父链核验根，元数据读取上限 256 KiB。根由受支持的宿主标识确认，包括 `source: "vscode"` 或 `originator: "codex_work_desktop"`。遇到缺失、歧义或循环引用时报告校验失败。服务验证引用的文件、期限及重新解析的宿主父链。 [获取上下文](../skills/multi-agent-dispatch/SKILL.md#获取根会话上下文)

上下文默认有效 5 分钟，从原宿主上下文刷新。引用的用途是路由和根绑定。本机同 OS 账户的进程仍处于同一信任边界。公开工具接收 `context` 与本根任务的键或 ID。每个子进程的控制仍取决于原所有者。

Windows 上已有运行目录可能以另一条路径记录。根池会核对目录的物理身份、派生的 worker 路径及每一级目录归属。两个写法指向同一受管目录时，原任务、租约和活动锁可继续使用。其他目录、链接和无法核实的归属仍会阻止准入。同一已验证根下的多个 Sol 若使用不同 cwd，应使用该根已批准工作区（托管运行时为对应可信项目）内的独立 worktree 或子目录。独立目录是协调和写入边界，不是根池提供的文件系统互斥。`writes` 指 cwd 内的绝对文件，`writeScopes` 指 cwd 内的现有目录，二者是任务书。正式文件的合并、集成验收和安装仍只由指定集成人按原权限完成。

同一根池的 `get_dispatch_path` 读回当前根路径。已验证的原根使用 `set_dispatch_path` 更新后续任务的路径，`hold_dispatch_path` 与 `release_dispatch_path` 覆盖一次原生交接。截止到 Sol 或 Astra 时，执行层任务请求不会创建 DSH worker 或派发 Gemini/Claude。已有任务继续按原键及原入口查询。 [会话设置与一次性覆盖](../skills/multi-agent-dispatch/references/dispatch-paths.md#会话设置与仅本次覆盖)

| 状态 | 归属与处理 |
|---|---|
| 初次派单 | 延迟建立根绑定，独占预留一个 worker。 |
| 可认定未受理 | 按结构化决定释放预留。模式 2 的 WorkBuddy 预留使用本根交接记录。 |
| 已受理 | 以实际任务、绑定及运行操作为准，查询和取消找原所有者。 |
| 启动中或未知 | 占用容量，保留原 worker，避免重复提交。 |
| 终态重放 | 按本根原键或实际任务映射获取旧回执。 |
| 空闲回收 | 依据实际任务的最后活动时间释放 ordinal，保留根的历史与 runtime。 |

传统独立根池的全局运行上限 `running_cap` 默认 3，含启动、活跃和未知任务。`binding_cap` 未配置时不限，用于单独限制可绑定根数。这是任务并发容量，不是 Sol 数量，也不套用于启用 `runtime_config` 的中央托管运行时。中央托管运行时按当前容量、账户额度和准入限制并行。同一根可分配多个 worker，仍受所属入口的容量与账号并行上限约束。`ttl_hours` 默认 24。根的 `dsh/`、`hy4/`、`routing/` 及额外 `workers/<number>/dsh/` 分别留存对应状态。续跑由原实际会话和 cwd 找回 worker。服务内部用 generation、lease 和一次性 operation proof 校验操作。非所有者得到可读快照。

池读取已有 schema 1 和 2 状态，绑定和日程更新写入 schema 3。升级访问同一池的进程前，先使现有活动任务取得终态。旧回执继续在其实际作用域使用。

## 验证

`tests/pool.test.mjs` 覆盖绑定、容量、归属、过期及父链。`tests/pool-mcp.test.mjs` 通过 stdio fixture 覆盖多个合成根、同根多 worker、root2 隔离、全局容量、峰谷、WorkBuddy 交接和 HY4 范围。

先前 Windows 临时 stdio 验收中，同一真实根在两个批准的 cwd 完成 DSH 文件任务，取得独立会话和可回读的原键。另有两个真实命名实例的并行结果。独立合成根的并发由 mock stdio 覆盖。各安装环境继续按本机宿主、加载的服务和实际归属验收。这些记录证明本机 DSH 任务并发和隔离，不单独证明两个真实 Sol 已由宿主创建并并行。后者按实际宿主 agent ID、模型/档位和回执验收。 [完整验收](implementation.md#验收)
