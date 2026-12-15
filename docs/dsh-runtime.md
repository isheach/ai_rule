# DSH 常驻调度与控制台

在另一台电脑部署当前 Windows 用户共用的入口时，从 [给 AI 的 Windows 安装指南](windows-framework-install.md) 开始。

订阅 Sol 的 `dsh-root-pool` 与受保护 API Sol 的 `sol-coordinator` 可以共用一个本机调度域。逻辑 DSF、名称、账号和任务回执保存在同一个运行时。已接入的 MCP 可通过 Windows 计划任务按需启动普通用户的后台服务。计划任务使用隐藏控制台的专用宿主。正式桌面快捷方式可按需启动同一服务，桌面托盘在断线后自动接回。关闭窗口会收进托盘，选择「退出面板」会结束面板，后台服务和原任务继续运行。

## Windows 空闲连接回收

Codex 会为每条已注册的 stdio 连接启动程序。安装轻量连接程序后，每条连接仍有自己的标准输入输出、环境、工作目录和权限。读取工具列表后空闲 5 秒释放 Node，普通工具调用后空闲 120 秒释放。心跳由连接程序直接应答。下一次请求自动启动同一个入口，仅重做初始化，不重发历史任务。

未收到回复、遇到不明受理状态、已启动且尚未观察到终态的任务都会保留进程。旧版独立服务尤其需要这种保护。宿主关闭管道后连接程序退出。中央常驻服务、托盘、账号、会话、回执和工作区文件不参与回收。

Windows 构建需要 Rust MSVC、Python 3.12 或更新版本，以及已注册的 Node。使用同一普通用户运行以下 PowerShell 命令。首次构建使用 Cargo.lock，已缓存依赖时可加 `-Offline`。生产检查只做 MCP 初始化、工具列表和心跳。安装会核对工具列表，备份配置，并仅替换已识别的本地 DSH/Sol 入口的 command。安装前已打开的连接保持原状，在 Codex 下次加载入口时换用新程序。

```powershell
./scripts/install-stdio-gc.ps1 -Mode probe
./scripts/install-stdio-gc.ps1 -Mode install
```

恢复时运行 `./scripts/install-stdio-gc.ps1 -Mode restore -RestoreBinary <安装时输出的完整程序路径>`。恢复命令保留当前配置中的其他设置。使用原有框架安装程序重新生成注册项后，可再次运行本脚本检查和安装。

## 托管 DSF 的图片与故障恢复

OpenCode Go DSF 的本机文字接口不接收图片。托管客户端关闭 `read_image`。旧会话续接时只在发送前把工具产生的图片替换成未收到像素的提示，保留工具文字、本地原图与原会话。回执的 `image_projection` 给出单次移除的最大张数、处理过的请求数和 `pixels_forwarded:false`。直接传入的用户图片会返回 `DSH_IMAGE_REVIEW_REQUIRED`。按用户授权先交给指定看图模型，将文字结论交给 DSF 实施，终审另行提交真实新截图。

本机环境探测遇到临时资源错误时只再探测一次。运行中额度暂不可查时，在原任务内保留待发送的请求，受原截止时间和取消信号约束，单次最多等待 12 分钟。回执通过 `quota_wait` 显示等待，通过 `quota_recovery` 显示恢复次数和上次等待时间。Windows 上游查询超时为 15 秒，本地进程和通信合计留出 22 秒。同一凭据共享刷新，排队和运行中的任务对暂不可用的查询采用最长 15 秒的退避间隔。密钥错误、限流、余额限制等仍按原策略停止。不会因此重发已经提交的模型请求。

核实为本机探测、额度门禁、图片通道或本机协议拦截时，回执给出 `report_infrastructure_failure`、`failure_origin`、`counts_toward_attempt_limit:false`。这类中断仅计入 `dispatch_number`，不占用 `attempt_number` 的三次执行机会。只有能唯一还原的完整旧记录链才重新计算，原始记录不回写。先核对已发生的变更和原任务状态，经授权在故障恢复后沿原会话续接。未知结果只查原回执。

### 长会话和看图

每次推理独立检查消息条数和字节数。达到 384 条，或原包达到 512 KiB 且缩短长工具正文后仍超过 192 KiB 时，自动合并旧的完整工具往返。上一次启动失败不会清除这一能力。若单轮仍达 384 条，保留至少最近 64 条消息以及跨边界的工具组。原始历史和各级指令不改写。回执中的 `original_messages`、`sent_messages` 记录实际条数，便于排查本机 512 条上限。

Windows 上若 DSH 在执行本地 `--profile headless --help` 时异常退出，即使没有返回系统错误号，也仅重试一次该帮助命令。若再次失败或帮助内容缺少必需参数，保留对应阶段的未启动回执。不会因此重放模型请求或绕过工作区权限。

Windows 看图进程可用 12 秒清理管道和独立环境。收到完整的 `end_turn`、核对非空答复和型号且隔离环境清理通过后，迟到的退出错误记录为 `close_warning`。没有完整答复、隔离校验失败或未确认退出时不能判定成功，也不会自动重新投送。

反重力刚启动时若在 `set_model` 返回 `rpc_-32602`，等候 1.2 秒接收配置更新，仅再设置一次原型号。仍被拒绝则报告真实错误，附件不发出。此处理只在首次投送之前生效，不会重复发送已经提交的图片。

Windows 上，OpenCode Go 可独立选择网卡。使用已审核的升级入口 `scripts/setup-sol.ps1 -ExpectedRevision <完整提交号> -EnableOpenCodeGo -OpenCodeRoute Physical` 预览。在服务空闲并允许短暂重启时加 `-AllowBriefRestart -Apply`。此设置只作用于凭据代理对 opencode.ai 的用量和推理 HTTPS 请求，按连接选择具备网关的物理 Wi-Fi 或以太网源地址，不更改系统路由、DNS、证书验证、Google 或其他应用。没有可用的物理地址时请求可能失败。恢复默认出口使用 `-OpenCodeRoute System`。本版安装器在后续升级中省略该选项时沿用已安装版本的选择。

中央客户端查询或派单前的本机连通检查若在 1.5 秒超时，仅重试一次检查，总预算 8 秒。若仍超时，返回 `RUNTIME_PROBE_TIMEOUT`，本次操作尚未发送，已有任务可能仍在运行。沿原任务 ID 查回执，禁止因查询超时重发任务。已发出的操作、用户取消及协议错误均不重试。

若缩短历史工具输出后仍有超过 192 KiB 的单次推理中断，获授权的原 DSF 显式续接可进一步精简此前已配对的工具调用和结果，保留工具名称与省略标记。用户指令、助手正文、当前轮次的工具调用与未配对记录保留。用 `prior_tool_exchanges_condensed` 查看涉及的调用数量。原始记录未改，不能从省略标记推断当时操作成功。

DSF 发出的单次请求达到 256 KiB 后，框架只缩短较早的长工具输出，保留头尾和省略提示。用户要求、工具调用、当前批次的结果和原始会话不变。长请求已指定的生成上限最多 16384 个词元，模型和推理档位保持不变。通过 `history_projection` 核对处理前后字节数，通过 `last_inference_ms` 核对耗时。让执行者把长改动拆成可验证的小段，写入一段就检查一段。

若工作进程已结束且有实际推理超时或响应中断的记录，框架标明 `upstream_outcome:unknown`。上游可能已产生用量。核对原任务、活动状态和落盘进度后，按用户授权沿原会话接续未完成的工作。不能自动重发原请求，也不把它算作执行者放弃。仍在运行或状态未知时继续观察原任务。

### Gemini 生图与图片交付

中央订阅入口收到 Gemini 独立生图或按图重绘请求，直接调用 `start_pool_task`。使用 `backend:"Gemini"`、`purpose:"image_generation"`、`capability:"workspace-write"`、`permissionMode:"workspace-write"`、`acceptAntigravityUsage:true` 和指定型号。按原路径派发，保留 `cwd`、`prompt`、新任务键和原调用方。不必先查模型菜单或做预检。可用 `writes:[{mode:"create",path:"D:\\project\\cover.png"}]` 指向工作区内新文件，省略时自动命名。支持 PNG 和 JPEG。按图重绘时另传 1 至 4 张已授权的 `imageAttachments` 与 `acceptImageAttachments:true`。不传旧会话、命令或目录写入范围。每次生成一张。成功须有 `dispatched:true`、`status:"completed"` 及 `generated_image`，按 `cwd` 下的 `relative_path` 核对文件和 `sha256`。Gemini 提供绘图说明不等于已生图。

旧聊天如果缓存了只支持 Terra 生图的 MCP 进程，先用原任务键核对是否已受理。仅在明确未投送时，使用本机注册的 Node 和同一套 `bridges/provider/vision-cli.mjs pool start --config <原 pool.local.json 绝对路径>`，从标准输入传不含 `context` 的同一 JSON 请求。原键、原模型与授权不变。用同一入口 `pool get` 或 `pool wait` 查询。投送后不重复发送。

生图工具只运行在独立的 Google 会话内。中央服务核实工具完成事件，从同一会话的临时目录读取成图，按输出扩展名编码，并在项目授权内新建文件。原看图进程、反重力 Claude 和普通文本路径的工具权限保持不变。文件已存在时请换新文件名。

生图回执的 `attachments` 与 `attachment_sizes` 分别记录交给 Gemini 的附件数和实际尺寸。`reference_handoff` 反映生图工具参数中的参考图路径是否与暂存副本相符。`matched` 表示路径和顺序一致，`unconfirmed` 表示上游未返回可核对的参数，`mismatch` 或 `omitted` 时不要宣称工具严格使用了这些参考图。该字段不决定是否派发。

Google 生图工具返回失败时，DSH 在原会话短暂等候补充说明，不再发起调用。`generation_reason` 是经过筛选的错误分类。`reason_source` 为 `tool_event` 时来自工具回执，`model_report` 仅代表模型的解释，`none` 表示未取得具体原因。遇到 `not_reported` 不推断为额度、网络或内容问题。失败后不自动补发。

Gemini 和反重力 Claude 支持同一可信项目内共享的硬链接图片。只从指定路径读取，其他名称仅用于核对项目边界。看图会话按实际配置字段设置指定模型与档位，处理分批确认。仅在发图前处理临时设置错误。默认看图限时 360 秒，可按任务指定至 600 秒，更短的明确限时仍有效。失败时查 `failure_stage`、`setup_reason` 和 `dispatched`，已发出的图片不会自动重投。

## Windows 桌面控制台

有正式历史的运行时可以在 `dsh-runtime.local.json` 设置 `recovery_dir`，使用普通用户的独立私有目录，放在 Codex 应用缓存和项目目录之外。Windows 安装脚本会核对或准备目录权限。用已有的原连接文件和账本启动后，服务会在该目录维护带校验的检查点。检查点包括原本机连接凭据和中央账本，按私有运行资料保管。供应商原始回执、模型会话文件和 Windows 凭据服务各自使用原有存储。

服务先独占本机端口，再打开或恢复存储。存在有效检查点时，可按原连接身份补回缺失的缓存文件。原文件与检查点冲突、校验失败或两边都缺失时，入口会报告需要恢复原资料。已经监听的旧进程应保留，先用原连接身份核对现有任务及账本修订号。存量运行时的恢复目录由原资料建立。

构建后双击 `dist\DSH Console.exe` 打开独立预览。隔离预览首选 `http://127.0.0.2:47887/`。首选端口被占用时，系统在同一回环地址分配空闲端口，界面顶部显示实际地址。每个窗口使用独立的示例数据和管理会话，关闭即清除。启动器使用 Node 22 以上和系统 Microsoft Edge WebView2 Runtime，请把它保留在本副本的 `dist` 目录内。

需要从源码构建时，在 Windows 使用 `scripts\build-console.ps1`。已有正在运行并获授权的常驻调度服务时，可以在资源管理器中把它的运行时配置文件拖到 EXE，也可用 `DSH Console.exe --connect` 打开 Windows 文件选择器。经常连接同一服务时，可给快捷方式传入 `--config "D:\实际绝对路径\dsh-runtime.local.json"`。正式运行时继续使用 `127.0.0.1` 及其配置端口（默认 `47831`）。连接使用该服务的一次性控制台链接，功能以该服务的版本为准。关闭连接窗口后，设置保留在服务中，原任务继续执行。

## 本机准备

1. 获取并核对指定提交。准备 64 位 Windows、Node 22 或更新版本、支持 `--patch` 的 DSH headless，以及 [已批准项目的根池配置](root-pool.md)。新版 DSH 需要支持 `llm-pi-ai` 自定义 OpenAI Chat Completions 路由。常驻运行时为每个 DSF 使用独立的 DSH home 和本地推理代理。 [DSH 配置说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.md)
2. 安装或升级同一 [Windows 凭据 Broker](sol-coordinator.md#本机设置) 到本修订，保留现有策略、API 角色和配额。Broker 通过独立服务身份保护 OpenCode Go 密钥。普通用户用预先安装的 Broker 与运行时通信。对已有 Broker 可用 `scripts\setup-sol.ps1 -ExpectedRevision $revision -EnableOpenCodeGo` 预览升级，加 `-Apply` 应用，其中 `$revision` 是已核对的完整 Git 提交。先等在途调用结束。Broker 正在运行时需显式传入 `-AllowBriefRestart`。
3. 复制 [运行时模板](../config/dsh-runtime.example.json)，填写本机绝对路径。`pool_config` 指向现有根池配置。若也使用 API Sol 或已配置的 WorkBuddy DSF，在运行时配置中加入 `sol_config` 指向已核对的 Sol 配置，该配置需指向同一个根池。可选 `workbuddy_probe_cwd` 取已授权的 WorkBuddy 项目路径。`state_dir` 与批准项目、旧运行目录及会话上下文目录分开。端口默认 `47831`。
4. 用同一个普通 Windows 用户在 PowerShell 注册 Demand 任务。任务以 InteractiveToken 和 Limited 权限运行，无登录或开机触发器，也没有固定执行时限。Broker 保持独立服务身份。Windows 注销、挂起与管理员停止任务可能影响系统是否保留进程，之后以重新连接状态和原回执为准。

使用 `recovery_dir` 的全新环境运行 `install-runtime.ps1 -RuntimeConfig $config -Initialize -Start`，启动后用 `node $runtime probe --config $config` 只读确认。已有环境省略 `-Initialize`，使用原账本、身份配对和正式配置。

```powershell
$repo = 'D:\ai_rule'
$config = 'D:\ai_rule-state\dsh-runtime.local.json'
$runtime = Join-Path $repo 'bridges\runtime\cli.mjs'
& (Join-Path $repo 'scripts\install-runtime.ps1') -RuntimeConfig $config
node $runtime console --config $config
```

用本机浏览器打开命令给出的两分钟一次性链接。控制台可独立弹出，活动与闲置会话共用一个列表滚动区。窄窗口可在「会话」和「设置与额度」间切换。控制台使用本机管理会话。添加凭据时，先在 OpenCode Console 关闭该订阅的 Extra Usage，再在 OpenCode Go 表单输入密钥。额度探测使用只读 Usage API。 [OpenCode Go 额度和 Extra Usage](https://opencode.ai/docs/console/go/)

维护时先用本地认证状态确认任务已结束及当前运行时 PID。用 `scripts\stop-runtime-task.ps1 -RuntimeConfig $config -ExpectedPid <PID>` 请求优雅退出。加 `-VerifyOnly` 可验证停机通道。计划任务回到「就绪」后可安装升级，再通过相同入口启动。

## 迁移与切换

先让原入口的活动任务、未确认的 WorkBuddy/HY4 交接以及 API 协调取得原回执。迁移预览会盘点标准根池、标准独立 DSH 实例及所配置的 Sol 协调回执。活动或未知任务、旧运行锁、超出已批准项目的记录会阻止导入。保留旧源码指向的运行状态，关掉旧 MCP 的启动者或守护项后执行切换。自定义运行目录和第三方守护项由目标宿主逐项核实。

多项目共用用户运行目录时，可在运行时配置用 `"legacy_instances": ["default", "project-name"]` 指定本次迁移的标准独立实例。`default` 对应 `dsh-opencode-go`，其他名称对应同名实例。空列表只检查根池和配置的 Sol 历史，省略字段沿用原有的全部标准实例扫描。预览、导入、核验和退役使用同一份选择。所选实例的锁、未确认任务和工作区检查继续生效。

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
| 查询与等待 | 保存原 `task_id` / `idempotencyKey` 和 `dsf_id`。重新打开正常入口后按原回执观察。跨 scope 查询同时提供 `dsfId` 和任务 ID。回执的 `controller_epoch` 为当前版本，`admitted_controller_epoch` 为任务受理时版本。 |
| 继续或取消 | 有权的 Sol 提供稳定 `dsfId` 与当前 `controllerEpoch`。继续执行使用同一个 DSF、工作区、账号版本和新的任务键。 |
| 控制权转交 | `transfer_pool_controller` 或 `transfer_sol_dsf_controller` 校验转入方 `targetContext`、`targetSource`、`controllerEpoch` 和新的 `commandId`。只有一个控制者可继续提交或取消。 |
| 原聊天已退出 | 本机用户可以用 `takeover --config ... --context ... --source subscription\|api --dsf ... --epoch ...` 授予另一个已核验的 Sol 控制权。导入项初次认领使用 epoch `0`。 |

### 自动复用空闲子代理

继续使用原入口并给新任务一个新的 `idempotencyKey`。未指定旧会话时，托管运行时在通过原有授权和路由校验后，优先选择同一已验聊天、同一 Sol 控制者、同一项目和工作目录下的已确认空闲会话。续接还要求协调来源、后端、账号、模型、思考档位和权限范围一致。会话繁忙、已归档、结果不明、上下文过长或缺少匹配证据时，新任务按原路由新开。图片审阅每次使用独立会话。七天归档继续生效。

原明确续跑入口仍可用。同一任务中断后按原 ID 或幂等键查询。需要为新任务单独开会话时，在已刷新工具说明的入口传 `newSession:true`，省略旧会话标识。已经打开并缓存旧工具定义的聊天，省略此字段也能使用运行时的自动复用。DSF 的任务回执使用 `session_reuse` 说明本次选择，并由原生执行回执确认是否真的续接。托管文本 provider 只有能核验同一登录身份时才参加自动选择，原用量和内容授权照常检查。

DSF 最近一次可信输入超过 96,000 tokens，或最近样本之后有超过六项未报告有效输入用量，运行时会新开。较早的托管只读会话可以使用保存完整的任务权限和归属记录。缺少既有写入授权记录时可沿原 ID 显式续跑。文本 provider 依据原生用量控制上下文上限，无法确认原生用量或登录代际时会新开。

已登记的 Windows Antigravity 文字通道支持一项单独的本机登录代际检查，默认关闭。只有已授权的维护者才能在受保护恢复目录启用此项。它只适用于经核验的官方默认登录。认证配置或登录代际变化时按新任务原授权正常新开。同一登录代际上，经原工具权限和协议验证的兼容升级可继续原有七天复用规则。此设置不影响图片和第三方 Claude Code。

托管运行时允许符合原调度和供应商配额的独立任务并行运行。账号的最大并行数可留空，或设为正整数。旧版所有账号均受六条全局限制，旧数据没有区分手填的六和默认的六。升级将旧的六视为原默认值，保留旧数据中实际起约束作用的更小账号上限。升级后明确保存的并行数会按所填值执行。请求按提交次序检查，某个固定账号不可用时继续检查后续任务。崩溃重启后保留原任务回执和已接工作。旧 worker 状态未知且工作区重叠时，后续任务继续等待可核实结果。

Windows 会记录启动事件标识。新版本机 Job 启动器确认原进程组清空后，也可以写下对应任务和运行版本的停止证据。恢复先核对原 DSH 请求、实例和活动锁，仅对能够确认归属的记录做收尾。缺少证据的任务继续等待，旧版本只记录启动时长时也按未核实处理。

控制权交接使用独立的 controller epoch，并保留运行 epoch、绑定版本与最小接续信息。绑定更新不会重写旧任务的计费归属。已运行的 DSF 进入待换绑时会完成在途请求和工具阶段，拒绝新的模型请求，等 worker 退出并提交本地会话检查点后才原子切换。手动换号后的继续使用本地 DSH 会话的消息历史。远端账号专属响应 ID 由原账号管理。

## 会话名称、记录和 Sol 来源

新会话可使用派单时提供的简短 `title`。省略时，本机尝试从首项任务提取简短主题。DSF、Gemini 和反重力 Claude 都支持中文标题和「重命名」。同一执行会话继续接单时保留名称。旧回执有适合公开显示的任务标题时可据此补名，信息不足时显示渠道和短 ID。命名只在本机处理。

任务到达终态后释放当次执行占用，仍保留会话、接续标识和任务回执。闲置执行会话按 [七天归档规则](#执行会话归档) 移出活动列表。详情显示最近八项任务，更早的可按原 ID 或幂等键查找。旧的非托管根池默认在空闲 24 小时后清除绑定索引，旧目录及回执仍保留。控制台登录有效期为 12 小时，启动链接为两分钟一次性链接。

开启项目的 `managed_source_selection` 后，按对话在「Sol 协调来源」选择「订阅」或「受保护 API」，再点「保存 Sol 来源」。同一对话的「下一项执行者」另行选择。全新对话默认订阅 Sol，执行者缺省为 DSH。状态检查读取项目代理的实际就绪状态。已受理的任务用原入口和回执继续查看，旧 DSF 仍须由拥有其控制权的来源和会话续跑。 [项目 API 协调入口](sol-coordinator.md#同一项目的会话来源)

## 额度、用量与日程

- 同一个 OpenCode Go 订阅的多个 Key 设为同一个额度池。默认所有 OpenCode Go 账号都在共同额度池。分别购买且额度独立的订阅可显式设置不同池。系统以同池较保守的已核实窗口限制派发，并分开管理账号允许的并行数。账号可以同时服务多个 DSF。
- 受管 OpenCode Go 启动配置将 DSF 的输出预算对齐到本地受保护代理的 64,000 token 上限。会话继续使用本地标题，避免另发标题生成请求。
- 有相关工作时读取额度窗口，闲置时保留最近记录。派发与模型调用检查有效快照，失败退避并显示状态。窗口用量和重置来自官方 API。百分比是额度用量，账号卡片另有本机已记录的 token 总量。若上游返回余额扣费，运行时阻止该额度池的后续推理，等用户确认修复并验证凭据。 [OpenCode Go Usage](https://opencode.ai/docs/console/go/#usage-endpoint)
- 会话累计、当前任务与账号累计分别展示 input、output、cache read/write 和命中率。OpenAI 协议中总输入已计入缓存读取。`usage.opencode.tokens` 中的独立缓存项按官方口径合成总输入。output 已包含 reasoning 时保留原 output；缺失字段显示“未提供”。控制台区分有记录的请求数量与完整用量。 [OpenCode Cost](https://opencode.ai/docs/console/api/inference#cost)
- 界面管理命令走本机 API。重命名、换绑、账号登记与日程切换没有生成式模型调用。登记的新密钥只提交给固定 Windows Broker，在服务身份下加密。当前可登记的 API 供应商为 OpenCode Go。
- 在「会话」对应行打开「峰谷」，选择模式后点「保存」。同一 Codex 根对话内的执行会话共用设置，选择「继承全局」可取消对话覆盖。顶栏「全局峰谷」用于设置默认值，也可按 ID 查找其他已保存的根对话。已受理任务沿用原后端和受理时的模式。 [峰谷日历](offpeak-schedule.md)
- 有有效日历时可保存模式 `2` 和 `3`。模式 `2` 的峰时新任务需要就绪的 WorkBuddy DSF。模式 `3` 的 HY4 预准入回退可另行授权和配置。严格文本 Gemini 配置可用时还可选择模式 `4`，它让获准的新纯文本 DSH 任务在实际峰段走 Gemini。日历仍约束谷时 DSF 的峰前准入、任务预算及峰时硬停。 [WorkBuddy 项目入口](workbuddy-project-entry.md)
- 在正式控制台的「Google Antigravity」点「刷新额度」，通过已登录的官方 CLI 读取已验证分组和窗口。Windows CLI 1.5.22 起使用 `agy usage --json`。读取不启动模型。组内 5 小时、每周额度和记录时间各自保存，未返回或读取失败的数据保留原时间。后台合并同时发生的请求，并在失败后按退避重新读取。登录失效时面板显示登录提示，用户仍可打开官方 CLI 输入 `/usage` 查看原始面板。 [Antigravity 官方额度说明](https://antigravity.google/docs/cli/commands/usage/)

## Antigravity 项目执行入口

可先调用 `preflight_pool_task` 核对新任务的项目目录、权限、模型和档位。中央入口核对当前宿主、派发路径、日历和后端配置。`backend_source` 表示路线来源，`backend` 表示所选入口。DSH 或 WorkBuddy 的日历选择见 `scheduled_backend`。峰时自动转入 Gemini 时，`backend` 为 `gemini`，时段见 `schedule_at_admission`。执行权限见 `task.permission_mode` 和 `task.capability`。有可解析的模型和推理档位时返回 `configured_model` 和 `reasoning_effort`。实际提交时重新核对当时的日程和授权。这次检查不创建任务，也不使用模型额度。原生 CLI 的登录和启动结果仍以实际任务回执为准。

普通 Claude Code 已配置工作区写入时，在宿主批准的项目目录内运行。配置为纯文本的反重力后端使用独立的文本目录。上级交办只需回复文字的任务时可指定 `capability: "text-only"`，即使上级拥有项目写权限，也能直接收取文字答复。明确要求文件操作的任务仍按所选执行器的工作区能力处理。

保留 Windows CLI 1.5.21 和更早版本时，`scripts\build-antigravity-quota.ps1` 生成兼容用的 `dist\AntigravityQuotaPty.exe`。运行时使用已登录 `agy` 的同一 Windows 用户，并复用所配置的本机代理。独立预览可使用示例或手工记录。

本机正式 DSH 的文字和额度通道可启用固定、独立的 Windows 官方程序。安装时验证 Authenticode 签名，使用新版或文件物理身份发生变化时按批准摘要核对完整文件。专用子进程关闭自行更新，系统官方 CLI 可按原方式升级。已有回执和额度在固定程序核验失败时保留。图片审阅继续使用自己的原生运行程序和隔离配置。

启用本机自动对接后，原后台仅观察已登记系统 CLI 的文件变化。Google 的更新和安装仍由官方程序负责。检测到替换且任务空闲时，DSH 从正式程序路径复制经过认证的文件到受保护位置。新版必须在原账号、代理、模型和权限下通过 Gemini 与 Claude 的零输入首帧和两组四窗口的官方结构化额度。通过后才采用新副本，旧程序继续服务到切换完成。固定文件丢失或损坏时，优先从现存的已签名同摘要来源恢复。

原调度状态的 `antigravity_program` 给出 DSH 正在使用的版本、候选检查阶段、非敏感失败分类与下次检查时间。重大协议变更、校验不完整、网络故障或登录过期会保留最后可用副本并退避。正式登录失效时仍需在官方入口完成授权。后台资格没有模型生成或自动重提任务。

用运行项目常驻进程的 Windows 用户在官方 `agy` 登录。将 [文本 worker 配置](../bridges/provider/antigravity/ai-rule-worker-text.md) 放在批准项目的 `.agents/agents/ai-rule-worker-text/agent.md`，并在根池 JSON 的 `providers` 中配置 `gemini` 或 `antigravity-claude`。实测 `agy` 1.5.21 的空子目录能由该子目录的 Git 根发现这份配置。`executable` 指向官方 `agy.exe`，`model` 选默认值，`models` 用于安装登记、诊断和图片授权。需要本机代理时，`proxy` 只传给 Antigravity 子进程，回环地址仍直连。独立 Claude Code 使用 `claude`。 [CLI Headless](https://antigravity.google/docs/cli/headless/) [Google 第三方调用说明](https://antigravity.google/docs/faq/)

中央 DSH 的 Gemini 和反重力 Claude 纯文本入口（`strictTextOnly`）直接把指定的完整模型 ID 传给 `agy --model`。无需先查目录。状态中的 `model_selection: "provider"` 表示由官方 CLI 判断可用性，`supported.gemini` 仅列出建议项。可选预检中的 `model_availability: "not_checked"` 表示尚未请求提供方。若 CLI 拒绝型号，按原任务键查看 `configured_model`、`error_code` 与退出码。单次选择不改聊天设置，不自动替换模型。显式续接沿用原模型。图片与工作区工具仍按各自登记范围执行。

在经核实的 CLI 版本上，可设 `strictTextOnly: true`，将 `readOnly` 和 `workspaceWrite` 两个工作区能力设为 `false`。发送文本前，框架确认所选模型、会话、工作目录、Agent 和原生权限模式。客户端列出的可用工具发生变化时，正常文本派单继续；实际调用越出任务范围的工具时才中止。客户端正常退出并给出有效正文时，普通诊断警告不覆盖答复。升级候选 CLI 时仍单独检查其兼容性。 [CLI 权限](https://antigravity.google/docs/cli-permissions) [官方设置架构](https://antigravity.google/schemas/v1/settings.json)

首次在新电脑启用时，按 [Windows 安装指南](windows-framework-install.md#按需启用执行后端) 配置本机官方 CLI 和同一 Windows 用户的登录。受保护运行时已启动后，`node bridges/provider/check-antigravity.mjs --config <绝对根池JSON>` 读取它当前实际验证的 CLI 版本、资格阶段和两组额度。选择本机自动对接时，该命令不发模型请求。传统独立安装沿用原 `agy models` 检查。`get_pool_status` 的 `local_providers` 显示登记模型，`antigravity_program` 显示实际采用的版本和检查结果。用原任务键查看完整回执。

用户可以在同一 Codex 对话指定后续任务路线，中途也可以改。缺省为 current-chat，由本对话直接完成。用户明确选择后，由已验证的根或实际 Sol 调项目 MCP 的 `set_pool_route`，或在控制台的会话行保存。用 `get_pool_route` 查当前选择和该对话的模型会话。普通任务省略 `backend` 时按此选择执行，单项可明确指定 `backend`。已受理的任务与幂等键保留原路线。加载新版项目 MCP 后可使用这两个新工具。 [路径说明](../skills/multi-agent-dispatch/references/dispatch-paths.md)

Gemini 和 Antigravity Claude 沿各账号的原权限执行。任务内容与实际提交的最小文本须本来允许外发；Google 用量决定可按本机有效 AGENTS 的委托由 Sol 作出，没有该委托时按原门禁取得该项授权；无须逐单再问只适用于已有委托。每次调用仍须显式 `acceptAntigravityUsage: true`，缺省或 false 按原门禁拒绝，不得悄悄改 true。该字段只记录用量决定，不替代内容、附件、账号、预算或路径授权。图片仍须用户按项点名并同意发送指定附件，传 `acceptImageAttachments:true`，且 Google 用量为 true，只发送点名图片。正式纯文本配置只接受提供的文本，不会自动传入 Codex 聊天历史。明确续接时，前一项完成后保持相同后端、模型、目录、权限和 Google 运行身份，用新任务键并传原回执的 `session_id`。已明确选择 Antigravity Claude 时，默认派发路径接受这项选择，已定制的允许列表和临时限制仍有效；它是明确的主/直达/执行后端，不是 API `providerChildren` 的 peer。独立 Claude Code 使用 `Claude`，对应另一入口。决策层级、调用示例与旧聊天接入见已安装的 `multi-agent-dispatch` Skill 的 `references/antigravity-usage.md`。

## 验证

可运行 `npm test` 做离线验证。Linux 用隔离凭据和工具 fixture 验证双 MCP、队列、断开续等、控制权、绑定和真实 loopback 协议。Windows 还需核实实际 Demand 任务、普通用户身份、Broker 启动、实际 DSH 版本、到官方 OpenCode Go 的连接，以及用户授权的最小模型请求及回执。
## 执行会话归档

正式后台在成功启动时检查一次，随后每分钟检查。DSF、Gemini、Claude 等执行会话在所有任务确认结束、末次确认活动满 168 小时后移入「已归档」。运行中、排队、结果待确认、执行锁未释放和结束时间缺失的会话继续保留。DSF 的当前执行账号绑定释放，并保留原绑定信息供续接核验。

在「已归档」页可以查看原会话 ID、最近任务和归档时间，也可以恢复到执行列表。主动恢复后会在执行列表保留至少七天。获准的继续请求沿用原会话 ID 和权限。原账号绑定仍可用时沿用它。账号绑定变动的 DSF 先按面板选定可用账号再继续。根聊天、原任务查询、执行历史和提供方回执继续保留。每次实际归档的时间、执行者计数和判定活动时间保存在正式账本的 `session_retention.audit`。

## 当前 Windows 用户共用框架

一套托管配置可用于该 Windows 用户的可信 Codex 项目。将程序、配置和严格纯文本 Antigravity 工作目录放在用户级中央路径。用 `central_codex.user_config` 指向该用户的真实 Codex 配置，`central_codex.python` 指向物理 Python 3.11 及以上解释器，以读取 Codex 的项目信任标志。根池 `workspace_root` 指向中央纯文本工作目录，运行时、池、Sol 和上下文状态各自保留。升级已有常驻服务时，可通过 `central_codex.legacy_client` 保留原连接记录中精确的 `workspace_root` 和 `pool_config` 配对。无需重发或读出原账号凭据。

把同一中央池和 Sol 桥分别用 `dsh-framework` 与 `sol-coordinator-framework` 注册在当前用户的 Codex 配置。运行时使用真实对话根和调用者的宿主项目元数据、当前信任及已批准目录判定新任务范围。可信项目在自己的 Codex 对话中使用同一入口，项目的原专用流程和已受理任务按原回执继续。各对话的 Sol 来源、执行者和峰谷设置分别保存。管理控制台可看共享额度和各项目会话。项目入口按原归属查询本对话任务。
