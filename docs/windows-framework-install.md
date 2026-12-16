# Windows 同学新机安装指南

在目标电脑上以实际运行 Codex 的普通 Windows 用户操作。这套入口供该用户的可信 Codex 项目共用，后台默认监听 `127.0.0.1:47831`。保留其他用户、独立入口、现有任务和账号。先分辨是全新安装、原位升级，还是已有运行资料缺失。用户确认有授权后再写配置或进行维护停机。验收只读，真实模型派单需要另有授权。

## 把安装交给目标电脑上的 AI

把本页和发布方给出的完整 Git 提交 SHA 一起发给目标电脑上的 AI。可直接转发下面这段。

> 请在我这台 Windows 电脑上，用实际运行 Codex 的普通账号，按这份指南安装所给 GitHub 提交。先检查是否已有 DSH，保留原配置和任务。新机先装规则、共用运行时和 D 托盘，再按我选择的后端接入。请核对托盘连接和各后端的就绪状态。登录和密钥由我在自己的电脑上录入，真实模型请求另行授权。

只需要规则和 Skill 时，可先在固定源码目录运行 `node scripts/manage.mjs`，确认预览后运行 `node scripts/manage.mjs --apply`，再用 `node scripts/manage.mjs --verify` 检查 `rules_current`。需要 D 托盘和共用 MCP 时，继续完成下方首次安装。订阅协调、OpenCode Go 执行和受保护 Responses API 分别就绪后再按需使用。

## 确认目标和前置条件

- 准备 64 位 Windows、64 位 PowerShell 5.1 或更新版本、Git、[Node.js 22 或更新版本](https://nodejs.org/en/download)、Codex CLI，以及能运行 `--patch` 的 [DSH headless](dsh-runtime.md#本机准备)。跨项目检查使用 Python 3.11 或更新版本的实体 `python.exe`。Windows 控制台需要 .NET Framework 4.8 和 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download)。
- 首次在自己的电脑上打开实际使用的 Codex 并完成本机设置。检查这个 profile 的 `config.toml` 已存在，再在该宿主中批准确需接入的项目。订阅模式由实际 Codex 宿主提供已选模型，需登录自己的订阅账号。
- 查看 `codex mcp get dsh-framework --json`、`codex mcp get sol-coordinator-framework --json`、`Get-ScheduledTask -TaskName AiRuleDshRuntime-47831` 和 `Get-NetTCPConnection -LocalPort 47831 -State Listen`。命令提示找不到条目可作为检查结果。已有服务时先辨明其配置和进程归属。测试时可选空闲端口及独立目录。
- 从 [公开仓库 isheach/ai_rule](https://github.com/isheach/ai_rule) 取得发布方已核对的完整提交 SHA，并将其填入 `$revision`。已有安装沿用原程序目录和同一用户。不同 Windows 用户需要自己的凭据、配置及独立空闲端口。

## 全新安装

1. 将程序放在普通用户的稳定目录，在干净源码中构建控制台。`dist\DSH Console.exe` 是本机生成物。按 [固定源码修订](sol-coordinator.md#固定源码修订) 先核对所选分支或 PR 对应的 SHA。

   ```powershell
   $revision = Read-Host '输入已核对的完整 Git 提交 SHA'
   if ($revision -cnotmatch '^[0-9a-f]{40}$') { throw '需要完整的 Git 提交 SHA' }
   $homeDir = [Environment]::GetFolderPath('UserProfile')
   $framework = Join-Path $homeDir '.ai-rule-dsh\framework'
   $repo = Join-Path $framework 'source'
   [void][IO.Directory]::CreateDirectory($framework)
   git clone https://github.com/isheach/ai_rule.git $repo
   if ($LASTEXITCODE) { throw '克隆失败或目标已存在，请核实' }
   git -C $repo switch --detach $revision
   if ($LASTEXITCODE -or (git -C $repo rev-parse HEAD) -cne $revision) { throw '源码版本不符' }
   & (Join-Path $repo 'scripts\build-windows-framework.ps1')
   ```

   构建成功后，`dist` 中会生成 `DSH Console.exe`、`AntigravityQuotaPty.exe` 和 `DshRuntimeTaskHost.exe`。脚本使用固定版本并校验 SHA-256 的 WebView2 SDK。离线时可传 `-WebViewPackage` 指向同版 NuGet 包。构建及创建快捷方式时都会核对原生托盘的四份内嵌界面文件与同一源码一致，也可手动运行 `scripts/verify-console-assets.ps1` 复查。保留稳定目录的源码及相邻的 `dist`，从同一目录启动和升级。

2. 准备本机配置。以下使用默认 Codex profile 和只读根池。先从真实 Codex 宿主核对 `$codexProfile`，再从已安装的 DSH 核对 `$dshEntry`。非 npm 全局安装可把 `$dshEntry` 改成实际 JavaScript 入口。运行资料和恢复检查点放在程序、获准项目及 Codex 应用缓存外。脚本使用独占创建，已有配置应改走升级步骤。

   ```powershell
   $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
   $python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
   & $python -I -S -c 'import tomllib'
   if ($LASTEXITCODE) { throw '需要能读取 TOML 的实体 Python 3.11 或更新版本' }
   $codexProfile = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $homeDir '.codex' }
   $userConfig = (Resolve-Path -LiteralPath (Join-Path $codexProfile 'config.toml')).Path
   $dshEntry = (Resolve-Path -LiteralPath (Join-Path (npm.cmd root -g) '@deepseek-ai\dsh\lib\bin.js')).Path
   $port = 47831
   $configDir = Join-Path $framework 'config'
   $workspace = Join-Path $framework 'text-worker'
   $pool = Join-Path $framework 'pool'
   $contexts = Join-Path $framework 'contexts'
   $private = Join-Path $homeDir ".ai-rule-dsh\$port"
   $poolConfig = Join-Path $configDir 'pool.local.json'
   $runtimeConfig = Join-Path $configDir 'dsh-runtime.local.json'
   $solConfig = Join-Path $configDir 'sol.local.json'
   foreach ($dir in $configDir,$workspace,$pool,$contexts) { [void][IO.Directory]::CreateDirectory($dir) }
   foreach ($file in $poolConfig,$runtimeConfig,$solConfig) {
       if (Test-Path -LiteralPath $file) { throw "已有配置，请走升级步骤：$file" }
   }
   function Write-NewLocalJson($file, $value) {
       $bytes = [Text.UTF8Encoding]::new($false).GetBytes(($value | ConvertTo-Json -Depth 8))
       $output = [IO.File]::Open($file, 'CreateNew', 'Write', 'None')
       try { $output.Write($bytes, 0, $bytes.Length) } finally { $output.Dispose() }
   }
   Write-NewLocalJson $poolConfig @{
       pool_root = $pool; context_dir = $contexts; dsh_entry = $dshEntry
       schedule_config = Join-Path $repo 'config\offpeak.schedule.json'
       workspace_root = $workspace; allow_write = $false; runtime_config = $runtimeConfig
   }
   Write-NewLocalJson $solConfig @{
       state_dir = Join-Path $framework 'sol-state'; pool_config = $poolConfig
       managed_source_selection = $true; mcp_server_name = 'sol-coordinator-framework'
       openai = @{ model = 'gpt-6.2-sol'; reasoning_effort = 'max'; credential_source = 'windows-broker' }
   }
   Write-NewLocalJson $runtimeConfig @{
       state_dir = Join-Path $private 'state'; recovery_dir = Join-Path $private 'recovery'
       pool_config = $poolConfig; sol_config = $solConfig; port = $port; legacy_instances = @()
       central_codex = @{ user_config = $userConfig; python = $python }
   }
   ```

   `central_codex.user_config` 使用实际 `.codex\config.toml`。中央 `text-worker` 给共享入口提供固定工作目录。工作区任务的路径和权限仍按真实 Codex 对话、项目当前信任及本次授权核验。按需启用写入时，评审根池 `allow_write` 和 MCP 权限开关，两处都采用用户授权的范围。

3. 注册两个共用入口并初始化本机状态。以下 `add` 只用于确实缺少对应登记的环境。`-Initialize` 只用于确认无旧状态的首次安装。

   ```powershell
   codex mcp add dsh-framework -- $node (Join-Path $repo 'bridges\pool\server.mjs') --config $poolConfig --read-only
   if ($LASTEXITCODE) { throw 'DSH 登记失败' }
   codex mcp add sol-coordinator-framework -- $node (Join-Path $repo 'bridges\sol\server.mjs') --config $solConfig
   if ($LASTEXITCODE) { throw 'Sol 登记失败' }
   $runtimeCli = Join-Path $repo 'bridges\runtime\cli.mjs'
   & (Join-Path $repo 'scripts\install-runtime.ps1') -RuntimeConfig $runtimeConfig -Initialize
   ```

   如需在这次安装中启用 Gemini 和 Antigravity Claude，先在后台尚未启动时完成下文的[首次启用 Antigravity 文本](#首次启用-antigravity-文本)。默认只用 DSH 时可直接创建并打开快捷方式。

   ```powershell
   $launcher = & (Join-Path $repo 'scripts\install-desktop-launcher.ps1') -RuntimeConfig $runtimeConfig
   Start-Process -FilePath $launcher
   ```

   双击「DSH 启动器」会按需启动正式服务和 D 面板。计划任务 `AiRuleDshRuntime-<端口>` 保持当前普通用户身份，忽略重复启动；启动和读取额度都在后台运行。重复启动器会唤回同一个面板。验收用 `& $node $runtimeCli probe --config $runtimeConfig`，初次启动可等几秒后再查。

   关闭窗口会收进托盘，「退出面板」只退出控制台。服务恢复后，同一个窗口会自动重连。若不用托盘，可执行 `& $node $runtimeCli start --config $runtimeConfig`。单独传 `--config` 给 EXE 可连接已运行服务；双击无参数 EXE 则打开独立示例预览。

## 按需启用执行后端

### 订阅 Sol 与 OpenCode Go DSF

普通任务由当前对话执行。只有用户点名 DSF 时才需要准备 OpenCode Go 入口，使用已登记的 `deepseek-v4.1-flash/max`。执行需要已就绪的 DSH headless、Windows 凭据 Broker 和你本人获准使用的 OpenCode Go 订阅。

新机缺少 Broker 时，使用 [OpenCode Go 首装脚本](../scripts/setup-opencode-go.ps1) 从普通用户桌面 PowerShell 预览。

```powershell
$goSetup = Join-Path $repo 'scripts\setup-opencode-go.ps1'
& $goSetup -ExpectedRevision $revision
```

核对源码提交及普通用户身份后应用。应用只安装受保护的 Broker，过程中按 Windows 提示完成管理员确认。订阅路线不需要录入 OpenAI API 密钥。

```powershell
& $goSetup -ExpectedRevision $revision -Apply
```

先按[原生工具更新](native-tools.md)核对 Broker 的 inline_images 标记。已有该标记的 Broker 直接沿用。旧版缺少该能力时，用 `setup-sol.ps1 -ExpectedRevision $revision -EnableOpenCodeGo` 预览升级，确认后加 `-Apply`，并按其原维护流程处理在途任务。先在 [OpenCode Go 账户](https://opencode.ai/docs/console/go/) 关闭 Extra Usage，再由你本人在 D 控制台账户表单录入自己的 OpenCode Go 密钥。等控制台出现新鲜的账号额度和就绪状态，再通过该路线执行任务。

### 受保护 Responses API

需要 API Sol 时，按 [受保护 Broker 配置](sol-coordinator.md#本机设置) 使用同一固定提交的 `setup-sol.ps1`，并用 `-SolCoordinatorConfig $solConfig` 对齐中央配置。先预览再应用。需要登记密钥时，由你本人只在目标机受保护的交互提示中录入。`node "$repo\bridges\sol\cli.mjs" broker-status --config $solConfig` 检查本机就绪。真实付费模型请求按你的账号授权与配额执行。

### 首次启用 Antigravity 文本

用运行 DSH 的同一 Windows 普通账号，从 [Google 官方入口](https://antigravity.google/docs/cli/install/) 安装 `agy` 并亲自在本机登录。先在官方 CLI 核对该账号实际可选的模型。框架用本机已验签的官方程序建立信任，同学无需另取作者电脑上的旧版本文件。

完成共用运行时初始化后，保持该端口后台未启动。在普通桌面 PowerShell 给已获准的 `$workspace` 安装随同一提交发布的严格文本 worker，再运行 [Antigravity 首次信任脚本](../scripts/enable-antigravity-follow.ps1) 预览。模型填写你本人官方目录中支持的两个文本模型 ID。若需经本机已获准的回环代理，在 `$agyArgs` 中加入 `Proxy`，值使用 `http://127.0.0.1:<端口>`，两次调用采用同一设置。

```powershell
& (Join-Path $repo 'scripts\install-antigravity-text-worker.ps1') -WorkerDirectory $workspace
$agySetup = Join-Path $repo 'scripts\enable-antigravity-follow.ps1'
$agyArgs = @{
    RuntimeConfig = $runtimeConfig
    GeminiModel = Read-Host '本机 Gemini 默认模型 ID'
    ClaudeModel = Read-Host '本机 Antigravity Claude 模型 ID'
}
& $agySetup @agyArgs
```

确认配置、模型、程序签名检查及本机登录代际授权后，再应用。此步设置本机注册和保护开关，首次资格核验由启动后的后台在空闲时完成，无需发一条模型任务。

```powershell
& $agySetup @agyArgs -Apply -AcceptLocalLoginGeneration
```

启动 DSH 后，用 `node "$repo\bridges\provider\check-antigravity.mjs" --config $poolConfig` 回读该中央运行时的实际程序与就绪情况。把配置已启用、两条严格文本通道完成资格核验、实际用户授权并收到模型答复分开记录。以后官方 CLI 已在同机更新时，后台会在空闲时检查该版本，兼容性核验通过才启用。当前版本稳定时，也可核验兼容更新。

只发送该任务中本来获准外发的文字。真实任务需显式传 `acceptAntigravityUsage:true`。目标机本地规则已把用量决定委托给 Sol 时，沿用该授权。Antigravity Claude 使用 `backend: "Antigravity Claude"` 和 `purpose: "general"`。普通 Claude Code 使用它自己的官方 CLI 登录和 `providers.claude`。图片能力需要[另行部署隔离的 Windows 组件和哈希清单](antigravity-image-review.md)，并逐次同意发送点名的附件。通用 Windows 构建和文本启用不提供图片部署。本机专用 Google Drive 云备份不随公开安装交付。

账号、密钥与连接票据留在各自电脑。凭据仍有效时，服务会自动读取已启用后端的官方额度。断网后的旧读数只用作历史参考。报告就绪状态和脱敏计数。

## 原位升级和连接资料缺失

1. 用 `probe` 核对原 PID、活动、排队、未知任务和窗口归属。只有获得维护授权且任务状态确认结束后才停原登记任务。保全原配置、可验证的凭据和账本配对、最近保护检查点，以及原 Git 修订。保全副本留在当前用户的私有目录。
2. 原位升级保持登记指向同一个程序路径、运行时 JSON、状态目录和端口。在已有无窗口宿主的版本中，用 `& "$repo\scripts\stop-runtime-task.ps1" -RuntimeConfig $runtimeConfig -ExpectedPid $原认证PID` 请求优雅退出，可先加 `-VerifyOnly`。若原任务还直接启动旧 Node，核实动作和任务已空闲后，只停止该原计划任务。等待原 PID 退出及任务回到「就绪」。保存面板里需要保留的编辑，从系统托盘 D 图标选「退出面板」，以便重建它的 EXE。核对源码无本地改动，获取目标提交，在同一稳定目录检出并重新运行 `build-windows-framework.ps1`。需要增加 `recovery_dir` 的旧安装沿用真实原账本和原连接文件。
3. 以同一配置重跑 `install-runtime.ps1 -RuntimeConfig $runtimeConfig` 和 `install-desktop-launcher.ps1 -RuntimeConfig $runtimeConfig`，打开原 D 启动器并用 `probe` 验证。升级沿用现有账本，不传 `-Initialize`。原计划任务直接运行本目录的旧 Node 时，安装器会在它停止后保留任务身份并升级为无窗口启动。任务动作指向不同的版本化目录时，按该部署已有的受控切换方式处理。传统根池和自定义旧实例按 [原迁移流程](dsh-runtime.md#迁移与切换) 先预览、导入、核对原 ID，再切换入口。
4. 报 `RUNTIME_RECOVERY_REQUIRED` 时，保留仍监听的服务。确认现有原 `local-client.json` 和 `state.json` 是否成对，或是否存在与该配置匹配且校验有效的 `runtime-checkpoint.json`。有效检查点可补回丢失的工作文件，保留原身份，没有有效配对时保留现有材料并回报。由用户明确决定是否在新安装范围使用新账本。提供方独立回执可用原有项目身份查看，已保全的旧回执应留在原目录。
5. 更新程序或移动配置后，已载入的 Codex MCP 进程可能继续使用旧连接资料。先在原根对话核实，使用宿主支持的重新加载入口。若宿主只提供全局 MCP 刷新，应等其他聊天的工具调用完成并得到维护授权。新建正常连接时沿用原聊天身份、原任务编号及原后端。

启动失败时，保留失败现场和最新有效配对。只有在确认该配对兼容原程序且没有较新的任务状态会被回退时，才在维护窗口用 `git -C $repo switch --detach <原完整提交>` 恢复原程序，重建控制台并通过原任务启动。恢复运行资料时使用校验过的同源配对。已有连接但身份无法核验时，保留原进程和原资料供核查。

## 交付给用户的只读验收

- 记录 Git 完整 SHA、目标端口、原调度登记、监听 PID 及 `probe` 的认证结果。确认进程启动和额度读取不会增加可见窗口，重复打开快捷方式只唤回同一个 D 面板。还未启动时，`probe` 会报连接错误，可据此检查计划任务。查看新账本和缓存外检查点是否存在且权限独立，只汇报状态。
- 用实际桌面快捷方式打开 D 托盘，在顶栏「全局峰谷」和已有会话的「峰谷」中查看「模式 4 · 峰时 Gemini，谷时 DSF」。没有配置严格文本 Gemini 时选项显示未就绪，默认仍是模式 1。验收检查原生窗口及 EXE 内嵌资源。用 `node tests/desktop-tray.windows.mjs --mode4-only` 可在带 WebView 调试器的本机孤立环境验证原生面板保存和读回。 [模式 4 的启用条件](offpeak-schedule.md#模式-4-的设置与提交)
- 按实际注册运行 `pool/cli.mjs context --config <池配置>` 和 `sol/cli.mjs context --config <Sol 配置>`，让宿主为当前真实对话签发上下文。用其执行 `get_pool_status`、`get_sol_coordinator_mode` 及同范围的 `get_pool_task`。签发值及旧回执正文只在本地使用。用 `codex mcp get` 对照实际入口，检查托盘连接到同一端口。若要在 PowerShell 中解析含中文路径的 CLI JSON，先将 `[Console]::OutputEncoding` 与 `$OutputEncoding` 设置为 UTF-8。
- `probe` 的 `session_retention` 应显示 `idle_hours: 168`、`interval_ms: 60000` 和 `last_check`。后台启动时检查一次，之后每分钟检查。全部任务确认结束且自末次实际活动满七天的执行会话从面板活动列表移至「已归档」，DSF 释放执行账号绑定。可在已归档页恢复，仍以原任务编号查询。结果待确认或有活动锁的会话会保留；Codex 根聊天和提供方回执也保留。归档计数以实际读数为准。
- OpenCode Go 显示滚动窗口、本周和本月的已用比例。反重力按官方分组显示剩余比例。以带时间戳的成功在线读取为准。离线测试不会验证目标机账户或登录。
- 区分程序安装完成、MCP 认证连接、各后端就绪和真实模型调用。离线检查使用 `npm.cmd test`。构建后以普通 Windows 用户运行 `tests/runtime-task-host.windows.ps1` 验证独立端口首装、桌面冷启动和成对恢复，再用 `node tests/desktop-tray.windows.mjs --without-inspector` 验证独立测试托盘的收起、唤回与重连。这两项使用本机测试资料，无需模型账户。未录入后端凭据时可以交付安装层和认证层的结果。只有用户批准的真实模型任务才用来核验实际执行回执。
