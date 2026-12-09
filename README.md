# ai_rule

全新 Codex 会话的一般任务默认走 Astra → 订阅 GPT-6.2 Sol Max → DSH/OpenCode Go DSF。可单独选择从哪里进入、在哪一层结束以及由谁派发执行者。“这次 Astra → Sol，到 Sol 为止”由 Sol 自己完成和验收，路径内只有 Astra 和 Sol。DSF、Gemini 或 Claude 可由 Astra 直接派发，也可由 Sol 派发和验收。规则见 [AGENTS.md](AGENTS.md) · [multi-agent-dispatch Skill](skills/multi-agent-dispatch/SKILL.md)。

| 会话设置 | 全新会话默认 | 可选项 |
|---|---|---|
| 入口 `entryStructure` | `astra` | `astra`、`sol` |
| 截止层 `stopAt` | `executor` | `astra`、`sol`、`executor` |
| 执行者派发方 `dispatchVia` | `sol` | `sol`、`entry` |
| 允许代理 `allowedAgents` | 全部 | 按任务需要限制下游代理 |
| Sol 协调来源 | Codex 订阅 | 订阅、受保护 OpenAI Responses API |
| 一般任务后端 `backend` | DSH/OpenCode Go DSF | DSH、WorkBuddy DSF、Gemini、Claude，以及原有订阅 A 与 HY4 入口 |
| DSH 峰谷 | 1 无峰谷 | 1 无峰谷、2 实际峰时用 WorkBuddy DSF、3 原峰谷 |

“本会话以后到 Sol 为止”适用于后续新任务。“仅本次”使用单项覆盖。已受理任务沿用原路径、所有者、后端和回执。配置 Gemini 或 Claude 后，每项使用该执行者的任务显式选 `backend: "Gemini"` 或 `backend: "Claude"`。两者分别使用本机 Google Antigravity `agy` 或 Anthropic Claude Code `claude`，各自保留执行回执和会话。DSH 峰谷只作用于 DSH 路由。 [会话指令](docs/session-modes.md) · [字段、MCP 和 CLI 示例](skills/multi-agent-dispatch/references/dispatch-paths.md)

路径允许时，主机操作/验收、写作、绘图及图像生成与识别交 GPT-6.1 Terra Max，使用与 Sol 相同的已选来源。Sol 仅在路径允许时调 Terra 或 GPT-6 Luna Max 协作。订阅 Sol 到达截止层后使用宿主实际授权的工具。API Sol 到达截止层时只接受明确的只读文本任务。API 仅在明确选择和授权后使用。

## 常驻运行时和控制台

[Windows 安装指南](docs/windows-framework-install.md) 可直接交给目标电脑上的 AI。按固定提交在本机从源码构建 D 托盘、额度读取器和无窗口后台，使用自己的 Codex 和后端账号。控制台会断线重连，已确认结束且闲置满七天的执行会话会归档并保留历史。[运行时说明和旧版迁移](docs/dsh-runtime.md)

正式 Windows 安装可按需启用 Antigravity Gemini 和 Antigravity Claude 文字。DSH 首次使用这台电脑自己的官方 CLI 和登录验证，两条文字通道和额度检查通过后才采用独立执行副本。官方更新已经落到本机后，DSH 在空闲时检查并自动接入兼容版。截图审阅依赖另行验证的 Windows 隔离宿主。按需 Google Drive 备份依赖每台机器自己的授权出口和云盘设置，未包含在本发布。[新电脑步骤](docs/windows-framework-install.md#按需启用执行后端) · [截图审阅条件](docs/antigravity-image-review.md#host-requirements)

## Windows 安装

在运行 Codex 和 DSH 的普通 Windows 账户中操作，准备 Git、Node 22 或更新版本及能正常运行的 DSH headless 配置。DSH 所用路由为 `opencode-go / deepseek-v4.1-flash / max`。将示例的 `$sourceRoot` 设为要安装的本机源码副本的绝对路径。按未合并的 PR 或指定提交安装时，先获取并核对该提交。 [固定源码修订](docs/sol-coordinator.md#固定源码修订)

```powershell
$sourceRoot = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'ai_rule'
$manage = Join-Path $sourceRoot 'scripts\manage.mjs'
& {
    $ErrorActionPreference = 'Stop'
    if (-not (Test-Path -LiteralPath $sourceRoot)) {
        git clone --quiet https://github.com/isheach/ai_rule.git $sourceRoot
        if ($LASTEXITCODE -ne 0) { throw 'Git 克隆失败' }
    }
    node $manage --enable-dsh
    if ($LASTEXITCODE -ne 0) { throw '安装预览失败' }
    node $manage --apply --enable-dsh
    if ($LASTEXITCODE -ne 0) { throw '安装失败' }
    node $manage --verify
}
```

三个 Node 调用依次预览、应用以及检查文件与托管注册。DSH 预检查核对现有 CLI、headless 路由和工具参数。若需要手动定位入口，用 `--dsh-entry` 指向实际 `@deepseek-ai\dsh\lib\bin.js`。修订本机 headless 配置时，按原 profile 的结构合并相关字段。 [headless 配置示例](config/headless.patch.example.yml)

新 DSH 服务默认 `workspace-write`，按本次授权和宿主边界工作。可用 `-ReadOnly` 或 `--read-only` 设置服务只读，或以 `permissionMode: "read-only"` 限制单项任务。安装器保留已注册服务的显式只读设置。已有 WorkBuddy 或 HY4 的机器按下方对应文档管理这些入口。

Sol、Terra 与 Luna API 共用同一 Windows 项目、broker 和每小时配额。新装为 100 次/小时，缺少 `requests_per_hour` 的旧策略仍为 24，已有显式值保留。用固定修订的 `setup-sol.ps1 -EnableLunaApi` 预览，核对后加 `-Apply` 启用 Luna，沿用原密钥和滚动配额。服务运行时须等在途调用结束并显式使用 `-AllowBriefRestart`。订阅及 OpenCode Go/WorkBuddy 的额度按各自渠道计。 [启用 Luna API](docs/sol-coordinator.md#启用-luna-api) · [共享配额](docs/sol-coordinator.md#api-配额)

在目标 Windows 机核对安装结构，再按实际 Codex 宿主支持的方式加载，由真实 Sol 确认工具可用。已有任务先由原入口收尾。下一项已批准的任务可以核验真实调用者、任务回执和结果。若当前只具备云端源码入口，先完成代码和离线检查，目标机接入以本机证据另行核验。 [安装验收](docs/implementation.md)

## 可选入口

| 需要 | 设置说明 |
|---|---|
| 同一根会话并行多个独立 DSH 任务 | [DSH 根池](docs/root-pool.md) |
| 宿主按 MCP 服务分配多个独立 DSH 实例 | [DSH 命名实例](docs/multisession.md) |
| 设置订阅或 API 来源，启用 Luna 或 Terra API 并检查本机就绪 | [Sol 协调器与安装步骤](docs/sol-coordinator.md) |
| 设置截止层或用官方 CLI 接入 Gemini、Claude | [调度路径与官方 CLI](skills/multi-agent-dispatch/references/dispatch-paths.md) |
| 复用既有 WorkBuddy 安装、账户及项目授权 | [WorkBuddy DSF 项目入口](docs/workbuddy-project-entry.md) |
| 启用官方 CodeBuddy ACP 的 HY4 | [CodeBuddy ACP](docs/codebuddy-acp.md) |
| DSH 谷时治理及模式 2 实际峰时的 WorkBuddy 交接 | [峰谷调度](docs/offpeak-schedule.md) |
| 模式 3 中明确授权的 DSH → HY4 预准入回退 | [HY4 回退](docs/hy4-fallback.md) |
| Terra 专家任务（主机操作/验收、写作、绘图/图像） | [Terra 受保护入口](docs/terra-api.md) |

只部署 DSH 的电脑可以使用默认订阅 Sol → DSH、A、终止于 Sol 及所配日历的 DSH 时段。WorkBuddy 的注册检查在这类电脑上可以是 `false`。Gemini 和 Claude 分别按所需入口部署。项目入口的模板使用只读示例。已经批准读写或命令的研究项目按实际授权设置一次，同一项目的后续论文、数据、脚本与任务直接随派单更换。 [项目权限设置](docs/workbuddy-project-entry.md#项目配置)

## 更新规则与回滚

只更新规则及 Skill 时，先准备各目标机要安装的源码。更新已发布分支可在其实际副本运行 `git -C $sourceRoot pull --ff-only` 并检查 `HEAD`。安装尚未合并的 PR 或指定提交时，按固定源码流程检出。将 `$sourceRoot` 指向已核对的本机源码绝对路径，然后在目标普通用户账户运行以下命令。 [固定源码修订](docs/sol-coordinator.md#固定源码修订)

```powershell
$manage = Join-Path $sourceRoot 'scripts\manage.mjs'
& {
    $ErrorActionPreference = 'Stop'
    node $manage
    if ($LASTEXITCODE -ne 0) { throw '安装预览失败' }
    node $manage --apply
    if ($LASTEXITCODE -ne 0) { throw '规则安装失败' }
    node $manage --verify
}
```

无入口选项时，预览只列当前有效的全局 AGENTS 和 `~/.agents/skills/multi-agent-dispatch` 中的 Skill 及其引用。非空 `AGENTS.override.md` 是合并目标。验证时应看到 `rules_current: true`，表示这些文件与当前源码相符。若需更新某个 MCP 注册，按对应入口文档预览并应用。Git 同步的内容在各机器上分别安装，本机配置、凭据、会话及运行目录各自保留。

会话内继续已有工作时，让 Astra 与原 Sol 显式重读已安装规则。现有任务先保留原进程和权限。更新桥接源码或注册后，在任务取得终态时通过宿主支持的方式加载相关服务一次，再确认工具可见。同一已批准项目里的任务输入变更直接随派单传入。

应用命令输出本机备份 `manifest.json`，可用 `node $manage --rollback $manifest` 回滚，传入该 manifest 的绝对路径。安装后又修改过的目标需按哈希冲突提示核对并合并。备份留在本机。离线回归用 `npm.cmd --prefix $sourceRoot test`。 [实现边界与验收](docs/implementation.md)
