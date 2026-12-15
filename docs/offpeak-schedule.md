# DSH 峰谷调度

在当前 DSH 会话说“本会话用峰谷模式 4”可选择峰时 Gemini、谷时 DSF。“关闭峰谷”和“开启峰谷”分别对应 1 和 3。各选项、设置工具和续跑边界见 [DSH 调度参考](../skills/multi-agent-dispatch/references/dsh.md#schedulemode-如何作用)。

峰谷针对 DSH 路径生效。截止于 Astra 或 Sol 的任务由目标层直接完成。显式 Gemini 或 Claude 使用各自官方 CLI。模式 2 交接和模式 3 预准入回退使用本次路径允许的对应后端。 [调度路径](../skills/multi-agent-dispatch/references/dispatch-paths.md)

## 日历与状态

- 默认日历为工作日 UTC+8 的 09:00–12:00、14:00–18:00。例行日历由注册或内置配置提供。启用日历时，DSH 在峰前十分钟关闭新任务准入，谷时检查任务预算及 60 秒余量。 [仓库日历](../config/offpeak.schedule.json) · [OpenCode Go](https://opencode.ai/v2/docs/console/go/)
- 默认和命名实例可通过注册参数 `--schedule-config` 指定日历。安装器 `--offpeak-schedule` 绑定仓库日历，`--disable-offpeak-schedule` 移除这条定制注册参数。单个会话仍独立选择是否应用日历。注册或日历文件变化后，在活跃任务结束时按宿主方式加载。
- 共用中央运行时的订阅与受保护 API 使用同一根会话设置。用有效根上下文查看 `schedule.mode`、`phase` 和 `new_task_backend`。新任务还要通过对应后端的权限与预算门禁。
- 模式 2、3 和 4 的谷时 DSF 到峰时由进程所有者执行已配置的硬停。结果记录 `schedule_stopped` 和 `scheduled_peak`，沿用原任务终态。提前保存由实际执行者在预算内处理，宿主休眠可能推迟检查。

## 模式 2 的峰时派发

用实际峰段的已批准新任务验收。核对 DSH 回执是否预留交接、Sol 是否使用已加载且能力相符的 WorkBuddy DSF、领取是否只有一次，以及原键下是否回填实际任务 ID、会话 ID 和终态。峰前窗口与不能在谷时预算内完成的任务应保留相应门禁。 [领取与回填步骤](../skills/multi-agent-dispatch/references/workbuddy-peak.md)

已授权的工作目录、论文输入和能力随任务沿用。WorkBuddy 缺失或无法覆盖原范围时，验收回执应指出峰时阻塞。谷时任务可以按所选日历继续使用 DSH。 [WorkBuddy 本机配置](workbuddy-project-entry.md) · [API Sol 接入](sol-coordinator.md)

## 模式 3 的预准入策略

原日历按 DSH 准入与硬停执行。只有在本机显式授权且满足官方 ACP 准入时，合格的新任务可以一次尝试 HY4。 [授权与决策回执](hy4-fallback.md)

## 模式 4 的设置与提交

- **当前会话**。在 DSH 控制台的「会话」中找到对应行，打开「峰谷」，选「模式 4 · 峰时 Gemini，谷时 DSF」并点「保存」。窄窗口先点该行的「⋯」。选择「继承全局」可恢复继承。
- **全局默认**。点顶栏「全局峰谷」，选择模式 4 后点「应用」。独立设置过的会话沿用自身选择。只部署 DSF 的机器继续使用可用的模式。配置峰谷日历和符合要求的 Gemini 纯文本入口后才可选择模式 4。 [首次启用 Antigravity 文本](windows-framework-install.md#首次启用-antigravity-文本)
- **MCP 和 CLI**。订阅用 `set_pool_schedule` 传 `scheduleMode: 4`，用 `get_pool_status` 读回。受保护入口用 `set_sol_schedule` 和 `get_sol_schedule`。中央池的 `bridges/pool/exec.mjs --config <注册配置>` 可从标准输入接收 `{"action":"set-schedule","scheduleMode":4}`，用 `{"action":"status"}` 读回。订阅 `start_pool_task` 和 `run_pool_task` 也可只在单次请求传 `scheduleMode: 4`。旧客户端仍显示原枚举时，在原任务收尾后按宿主方式重新连接。

模式 4 对新的一般 DSH 任务使用实际受理时段。仅明确授权调度的任务采用日历。普通任务在本对话完成，明确指定后端的任务不按旧日程切换。点名 OpenCode Go DSF 时传 `model:"deepseek-v4.1-flash"`，峰时受阻会直接报告。明确选择其他渠道、专门用途、已有任务及明确继续的会话沿用原入口。峰前停止接单窗口沿用谷时门禁。达到峰段起点后，获准的纯文本任务才走 Gemini。峰段结束时恢复谷时，继续按日历检查 DSF 预算。过了时段仍用原键查询或重放原任务，已受理的 Gemini 继续完成。

峰时自动任务只使用获准分享的文字，例如 `prompt: "将随请求给出的短句译成中文：Daily run finished."`。提交时传 `capability: "text-only"`。未附文件、写入范围和命令时，继承的项目写权限自动收窄为 `read-only`。由获准的协调者就本次内容和 Google 用量传 `acceptAntigravityUsage: true`。自动 Gemini 不读取工作区，不执行写入和命令，也不接收图片。需要本机工具的任务可在 DSF 可接单时段提交。Gemini 不可用、派发路径无权限或内容未获同意时，调用按原门禁拒绝。受保护 Sol 仍执行原有 API 计费授权。

Windows 托盘的菜单来自 EXE 内嵌界面。升级时重建托盘 EXE，先保存需要保留的编辑，再从系统托盘的 D 图标选择「退出面板」，然后从原快捷方式打开新版。窗口的关闭按钮会把它隐藏到托盘。 [Windows 安装与验收](windows-framework-install.md)
