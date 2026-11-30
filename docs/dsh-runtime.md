# DSH 常驻调度与控制台

订阅 Sol 的 `dsh-root-pool` 与受保护 API Sol 的 `sol-coordinator` 可以共用一个本机调度域。逻辑 DSF、名称、账号和任务回执保存在同一个运行时。首次打开控制台或调用已接入的 MCP 时，Windows 任务计划程序按需启动普通用户的 Node 进程。关闭聊天、MCP 或控制台不会停止运行时。重启机器后首次使用时再启动。

## 本机准备

1. 获取并核对指定提交。准备 64 位 Windows、Node 22 或更新版本、支持 `--patch` 的 DSH headless，以及 [已批准项目的根池配置](root-pool.md)。新版 DSH 需要支持 `llm-pi-ai` 自定义 OpenAI Chat Completions 路由。常驻运行时为每个 DSF 使用独立的 DSH home 和本地推理代理。 [DSH 配置说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.md)
2. 安装或升级同一 [Windows 凭据 Broker](sol-coordinator.md#windows-安装) 到本修订，保留现有策略、API 角色和配额。Broker 通过独立服务身份保护 OpenCode Go 密钥。普通用户用预先安装的 Broker 与运行时通信。对已有 Broker 可用 `scripts\setup-sol.ps1 -ExpectedRevision $revision -EnableOpenCodeGo` 预览升级，加 `-Apply` 应用，其中 `$revision` 是已核对的完整 Git 提交。先等在途调用结束。Broker 正在运行时需显式传入 `-AllowBriefRestart`。
3. 复制 [运行时模板](../config/dsh-runtime.example.json)，填写本机绝对路径。`pool_config` 指向现有根池配置。若也使用 API Sol 或已配置的 WorkBuddy DSF，在运行时配置中加入 `sol_config` 指向已核对的 Sol 配置，该配置需指向同一个根池。可选 `workbuddy_probe_cwd` 取已授权的 WorkBuddy 项目路径。`state_dir` 与批准项目、旧运行目录及会话上下文目录分开。端口默认 `47831`。
4. 用同一个普通 Windows 用户在 PowerShell 注册 Demand 任务。任务以 InteractiveToken 和 Limited 权限运行，无登录或开机触发器，也没有固定执行时限。Broker 保持独立服务身份。Windows 注销、挂起与管理员停止任务可能影响系统是否保留进程，之后以重新连接状态和原回执为准。

```powershell
$repo = 'D:\ai_rule'
$config = 'D:\ai_rule-state\dsh-runtime.local.json'
$runtime = Join-Path $repo 'bridges\runtime\cli.mjs'
& (Join-Path $repo 'scripts\install-runtime.ps1') -RuntimeConfig $config
node $runtime console --config $config
```

用本机浏览器打开命令给出的两分钟一次性链接。控制台可独立弹出，也可在页面内折叠、拖动和上下滚动。控制台使用本机管理会话。添加凭据时，先在 OpenCode Console 关闭该订阅的 Extra Usage，再在 OpenCode Go 表单输入密钥。额度探测使用只读 Usage API。 [OpenCode Go 额度和 Extra Usage](https://opencode.ai/docs/console/go/)

## 迁移与切换

先让原入口的活动任务、未确认的 WorkBuddy/HY4 交接以及 API 协调取得原回执。迁移预览会盘点标准根池、标准独立 DSH 实例及所配置的 Sol 协调回执。活动或未知任务、旧运行锁、超出已批准项目的记录会阻止导入。保留旧源码指向的运行状态，关掉旧 MCP 的启动者或守护项后执行切换。自定义运行目录和第三方守护项由目标宿主逐项核实。

```powershell
node $runtime migrate --config $config
# 将预览返回的 fingerprint 写入变量，再应用同一份清单
node $runtime migrate --config $config --apply --expect $fingerprint
node $runtime migrate --config $config --verify
node $runtime migrate --config $config --cutover
```

导入保留任务 ID、已知会话、结果回执、权限与原日程。能安全识别的本地 DSH 日志复制到独立 home，其余使用原回执的本地接续信息。旧 OpenCode Go 的 DSF 显式绑定 `legacy-default`。在界面更新该账号，重新输入原密钥并验证额度。保留现有 API Sol journal 与 WorkBuddy 回执以便查询。核验通过后，`--cutover` 写入池配置的 `runtime_config`，备份原配置。原两个 MCP 注册依然是正常入口。新安装也可使用这套命令，空的旧清单同样可重复核验。

确认托管 MCP 已指向运行时，且相关本机活动任务已安全结束后，可指定原 `ai_rule` 负责的标准独立 DSH 注册做选择性退役。保留源码、回执和备份，并按目标宿主的实际注册重新加载。

```powershell
node $runtime migrate --config $config --cutover --retire dsh-opencode-go --codex-config 'C:\Users\YOUR_USER\.codex\config.toml'
```

每个 `--retire` 需要确切的服务名。退役检查托管区块、实际脚本与标准运行路径。使用自定义目录或手工注册的旧入口保留原样。Windows 计划任务、外部厂商服务、Broker 和用户旧凭据由原安装项单独管理。旧进程结束前应保持其原归属。

## 控制权与执行状态

| 操作 | 使用方式 |
|---|---|
| 新任务 | 使用原 `start_pool_task` / `run_pool_task` 或 `start_sol_coordination` / `run_sol_coordination`，携带已核实的宿主 `context` 与原权限参数。 |
| 订阅 Sol 直达 | 启用运行时后，受支持的 Codex 根会话可以为真实订阅 Sol 签发根池 `context`。宿主仍须实际提供所选 Sol。 |
| 查询与等待 | 保存原 `task_id` / `idempotencyKey` 和 `dsf_id`。重新打开正常入口后按原回执观察。跨 scope 查询同时提供 `dsfId` 和任务 ID。 |
| 继续或取消 | 有权的 Sol 提供稳定 `dsfId` 与当前 `controllerEpoch`。继续执行使用同一个 DSF、工作区、账号版本和新的任务键。 |
| 控制权转交 | `transfer_pool_controller` 或 `transfer_sol_dsf_controller` 校验转入方 `targetContext`、`targetSource`、`controllerEpoch` 和新的 `commandId`。只有一个控制者可继续提交或取消。 |
| 原聊天已退出 | 本机用户可以用 `takeover --config ... --context ... --source subscription\|api --dsf ... --epoch ...` 授予另一个已核验的 Sol 控制权。导入项初次认领使用 epoch `0`。 |

六槽统计启动中、模型请求、工具阶段、停止中与未知仍可能活动的 DSF。空闲 DSF 和已确认没有在途执行的配额等待项释放槽。请求按提交次序检查，某个固定账号不可用时继续检查后续任务。旧 worker 状态未知且工作区重叠时等待可核实结果。崩溃重启后，已排队任务可以继续派发，运行中的任务只有得到与原运行版本匹配的停止证据或已核实的机器重启才释放槽。保留旧回执与工作区状态。

控制权交接使用独立的 controller epoch，并保留运行 epoch、绑定版本与最小接续信息。绑定更新不会重写旧任务的计费归属。已运行的 DSF 进入待换绑时会完成在途请求和工具阶段，拒绝新的模型请求，等 worker 退出并提交本地会话检查点后才原子切换。手动换号后的继续使用本地 DSH 会话的消息历史。远端账号专属响应 ID 由原账号管理。

## 额度、用量与日程

- 同一个 OpenCode Go 订阅的多个 Key 设为同一个额度池。默认所有 OpenCode Go 账号都在共同额度池。分别购买且额度独立的订阅可显式设置不同池。系统以同池较保守的已核实窗口限制派发，并分开管理账号允许的并行数。账号可以同时服务多个 DSF。
- 后台约每分钟取一次 5 小时、周、月窗口，采集与界面独立。派发与模型调用检查有效快照，失败退避并显示状态。窗口用量和重置来自官方 API。百分比是额度用量，账号卡片另有本机已记录的 token 总量。若上游返回余额扣费，运行时阻止该额度池的后续推理，等用户确认修复并验证凭据。 [OpenCode Go Usage](https://opencode.ai/docs/console/go/#usage-endpoint)
- 会话累计、当前任务与账号累计分别展示 input、output、cache read/write 和命中率。OpenAI 协议中总输入已计入缓存读取。`usage.opencode.tokens` 中的独立缓存项按官方口径合成总输入。output 已包含 reasoning 时保留原 output；缺失字段显示“未提供”。控制台区分有记录的请求数量与完整用量。 [OpenCode Cost](https://opencode.ai/docs/console/api/inference#cost)
- 界面管理命令走本机 API。重命名、换绑、账号登记与日程切换没有生成式模型调用。登记的新密钥只提交给固定 Windows Broker，在服务身份下加密。当前可登记的 API 供应商为 OpenCode Go。
- 全域默认 `1`。已保存的根 scope 选择继续优先。`2` 在峰时用已核实的 WorkBuddy DSF，`3` 用原峰谷和明确配置的 HY4 预准入规则。模式 `2` 或 `3` 未就绪时界面显示具体路由状态。日程切换只影响随后受理的任务。原任务按已受理时的模式和后端执行，谷时 DSH 仍按原日历硬停。 [峰谷日历](offpeak-schedule.md)

## 验证

可运行 `npm test` 做离线验证。Linux 用隔离凭据和工具 fixture 验证双 MCP、队列、断开续等、控制权、绑定和真实 loopback 协议。Windows 还需核实实际 Demand 任务、普通用户身份、Broker 启动、实际 DSH 版本、到官方 OpenCode Go 的连接，以及用户授权的最小模型请求及回执。
