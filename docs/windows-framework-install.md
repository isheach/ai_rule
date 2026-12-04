# 给 AI 的 Windows 共用 DSH 安装指南

在目标电脑上以实际运行 Codex 的普通 Windows 用户操作。这套入口供该用户的可信 Codex 项目共用，后台默认监听 `127.0.0.1:47831`。保留其他用户、独立入口、现有任务和账号。先分辨是全新安装、原位升级，还是已有运行资料缺失。用户确认有授权后再写配置或进行维护停机。验收只读，真实模型派单需要另有授权。

## 确认目标和前置条件

- 准备 64 位 Windows、Git、Node.js 22 以上、Codex CLI，以及能运行 `--patch` 的 [DSH headless](dsh-runtime.md#本机准备)。跨项目检查使用 Python 3.11 以上的实体 `python.exe`。桌面控制台还需要 .NET Framework 4.8 和 Microsoft Edge WebView2 Runtime。
- 核实当前 Codex profile 的实际 `config.toml`，通常位于用户目录下的 `.codex`。中央工作区检查从该文件读取信任设置。用户用 Codex 界面批准真正要使用的项目目录。
- 查看 `codex mcp get dsh-framework --json`、`codex mcp get sol-coordinator-framework --json`、`Get-ScheduledTask -TaskName AiRuleDshRuntime-47831` 和 `Get-NetTCPConnection -LocalPort 47831 -State Listen`。命令提示找不到条目可作为检查结果。已有服务时先辨明其配置和进程归属。测试时可选空闲端口及独立目录。
- 只使用已核对的 Git 提交。将命令中的 `$revision` 设为该提交的完整 SHA。已有安装沿用原程序目录和同一用户。不同 Windows 用户需要自己的凭据、配置及独立空闲端口。

## 全新安装

1. 将程序放在普通用户的稳定目录，在干净源码中构建控制台。`dist\DSH Console.exe` 是本机生成物。按 [固定源码修订](sol-coordinator.md#固定源码修订) 先核对所选分支或 PR 对应的 SHA。

   ```powershell
   $revision = Read-Host '输入已核对的完整 Git 提交 SHA'
   if ($revision -cnotmatch '^[0-9a-f]{40}$') { throw '需要完整的 Git 提交 SHA' }
   $local = [Environment]::GetFolderPath('LocalApplicationData')
   $homeDir = [Environment]::GetFolderPath('UserProfile')
   $framework = Join-Path $local 'AiRuleFramework'
   $repo = Join-Path $framework 'source'
   [void][IO.Directory]::CreateDirectory($framework)
   git clone https://github.com/isheach/ai_rule.git $repo
   if ($LASTEXITCODE) { throw '克隆失败或目标已存在，请核实' }
   git -C $repo switch --detach $revision
   if ($LASTEXITCODE -or (git -C $repo rev-parse HEAD) -cne $revision) { throw '源码版本不符' }
   & (Join-Path $repo 'scripts\build-console.ps1')
   ```

   构建脚本核对固定版本的 WebView2 SDK 哈希。离线构建可用 `-WebViewPackage` 指向预先取得的同版本 NuGet 包。需要启用用户通用协调规则时，先 `node "$repo\scripts\manage.mjs"` 预览，再按权限运行同一命令加 `--apply`。这一步可以独立于运行时安装。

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

3. 注册两个正式入口，初始化带校验的本机配对，再从原调度入口启动。读取核对现有入口后，以下 `add` 只用于缺少对应登记的全新环境。安装器建立两个私有存储目录，`-Initialize` 只用于确认无旧状态的首次安装。`probe` 只连正在监听的服务。

   ```powershell
   codex mcp add dsh-framework -- $node (Join-Path $repo 'bridges\pool\server.mjs') --config $poolConfig --read-only
   if ($LASTEXITCODE) { throw 'DSH 登记失败' }
   codex mcp add sol-coordinator-framework -- $node (Join-Path $repo 'bridges\sol\server.mjs') --config $solConfig
   if ($LASTEXITCODE) { throw 'Sol 登记失败' }
   $runtimeCli = Join-Path $repo 'bridges\runtime\cli.mjs'
   & (Join-Path $repo 'scripts\install-runtime.ps1') -RuntimeConfig $runtimeConfig -Initialize -Start
   & $node $runtimeCli probe --config $runtimeConfig
   ```

   计划任务 `AiRuleDshRuntime-<端口>` 归当前普通用户，按需启动并忽略重复启动。新服务可能需要几秒准备，可以重复执行只读 `probe`。正式连接用以下控制台命令，也可把相同 EXE 和参数写入此用户的 Windows 快捷方式。

   ```powershell
   & (Join-Path $repo 'dist\DSH Console.exe') --config $runtimeConfig
   ```

   关闭窗口会收进托盘，托盘菜单「退出面板」只退出控制台。短暂断开后，面板会用同一路径重新读取连接资料并自动重试。双击无参数 EXE 打开的是独立示例预览。

## 按需启用执行后端

- **OpenCode Go DSF** 需要获准的 DSH headless、支持 OpenCode Go 的本机 `AiRuleSolBroker` 和有效订阅账号。若电脑还没有代理，按 [初次 Broker 安装](sol-coordinator.md#本机设置) 从同一固定提交预览和应用 `setup-sol.ps1`，可传 `-SolCoordinatorConfig $solConfig`。该入口会请求 UAC 和本机 OpenAI 密钥录入，并可生成 `sol-coordinator` 兼容登记。确认 `sol-coordinator-framework` 仍指向同一配置。已安装代理需要补 OpenCode Go 支持时，用 `setup-sol.ps1 -ExpectedRevision $revision -EnableOpenCodeGo` 预览，经授权后再加 `-Apply`。涉及正在运行的代理时，按该脚本的短停授权流程处理。用户先在 OpenCode 关闭该订阅的 Extra Usage，再通过 D 控制台的账户表单登记 OpenCode Go 密钥。
- **受保护 API Sol** 沿用同一代理和实际项目策略。`node "$repo\bridges\sol\cli.mjs" broker-status --config $solConfig` 只读验证本机就绪。后续发送付费模型请求前须有该请求的明确授权。
- **Gemini／Antigravity Claude** 用同一 Windows 用户登录官方 `agy`，按 [Antigravity 项目入口](dsh-runtime.md#antigravity-项目执行入口) 在 `pool.local.json` 设置实际允许的模型、权限和 `providers`。中央纯文本工作目录按所选配置安装该处说明的文字 worker。`node "$repo\bridges\provider\check-antigravity.mjs" --config $poolConfig` 只查询模型目录。若选用独立 **Claude Code**，沿用其官方 CLI 登录和 `providers.claude`。Google 的内容和用量授权随每个任务核对。

凭据交给用户在目标电脑的本机交互窗口录入。保留原代理、账本、提供方回执及模型会话目录。报告就绪状态和脱敏计数，密钥、连接票据及任务正文留在本机。

## 原位升级和连接资料缺失

1. 用 `probe` 核对原 PID、活动、排队、未知任务和窗口归属。只有获得维护授权且任务状态确认结束后才停原登记任务。保全原配置、可验证的凭据和账本配对、最近保护检查点，以及原 Git 修订。保全副本留在当前用户的私有目录。
2. 原位升级保持登记指向同一个程序路径、运行时 JSON、状态目录和端口。核实 Windows 计划任务的动作后，在维护窗口停止这一项已确认空闲的任务。核对源码无本地改动，从原仓库获取目标提交，在**同一稳定目录**检出已核对的干净版本，再构建新控制台。需要增加 `recovery_dir` 的旧安装使用独立的私有目录，沿用真实原账本和原连接文件。
3. 升级时运行 `install-runtime.ps1 -RuntimeConfig $runtimeConfig -Start`，用 `probe` 重验认证 PID、账本及七天归档。若旧任务动作指向不同版本化程序目录，按该部署已有的受控切换方式处理。常规安装器核验已有动作，保留原登记。传统根池和自定义旧实例按 [原迁移流程](dsh-runtime.md#迁移与切换) 先预览、导入、核对原 ID，再切换入口。
4. 报 `RUNTIME_RECOVERY_REQUIRED` 时，保留仍监听的服务。确认现有原 `local-client.json` 和 `state.json` 是否成对，或是否存在与该配置匹配且校验有效的 `runtime-checkpoint.json`。有效检查点可补回丢失的工作文件，保留原身份，没有有效配对时保留现有材料并回报。由用户明确决定是否在新安装范围使用新账本。提供方独立回执可用原有项目身份查看，已保全的旧回执应留在原目录。
5. 更新程序或移动配置后，已载入的 Codex MCP 进程可能继续使用旧连接资料。先在原根对话核实，使用宿主支持的重新加载入口。若宿主只提供全局 MCP 刷新，应等其他聊天的工具调用完成并得到维护授权。新建正常连接时沿用原聊天身份、原任务编号及原后端。

启动失败时，保留失败现场和最新有效配对。只有在确认该配对兼容原程序且没有较新的任务状态会被回退时，才在维护窗口用 `git -C $repo switch --detach <原完整提交>` 恢复原程序，重建控制台并通过原任务启动。恢复运行资料时使用校验过的同源配对。已有连接但身份无法核验时，保留原进程和原资料供核查。

## 交付给用户的只读验收

- 记录 Git 完整 SHA、目标端口、原调度登记、监听 PID 及 `probe` 的认证结果。还未启动时，`probe` 会报连接错误，可据此检查计划任务。查看新账本和缓存外检查点是否存在且权限独立，只汇报状态。
- 按实际注册运行 `pool/cli.mjs context --config <池配置>` 和 `sol/cli.mjs context --config <Sol 配置>`，让宿主为当前真实对话签发上下文。用其执行 `get_pool_status`、`get_sol_coordinator_mode` 及同范围的 `get_pool_task`。签发值及旧回执正文只在本地使用。用 `codex mcp get` 对照实际入口，检查托盘连接到同一端口。若要在 PowerShell 中解析含中文路径的 CLI JSON，先将 `[Console]::OutputEncoding` 与 `$OutputEncoding` 设置为 UTF-8。
- `probe` 的 `session_retention` 应显示 `idle_hours: 168`、`interval_ms: 60000` 和 `last_check`。后台启动时检查一次，之后每分钟检查。全部任务确认结束且自末次实际活动满七天的执行会话从面板活动列表移至「已归档」，DSF 释放执行账号绑定。可在已归档页恢复，仍以原任务编号查询。结果待确认或有活动锁的会话会保留；Codex 根聊天和提供方回执也保留。归档计数以实际读数为准。
- 区分安装完成、认证连接、各后端的本机就绪及真实模型调用。离线检查使用 `npm.cmd test`，构建后可运行 `node tests/desktop-tray.windows.mjs` 验证 Windows 托盘。长请求隔离测试 `tests/dsh-long-inference.windows.mjs` 接受本机编译的离线测试 EXE 和 DSH 随附的 OpenAI SDK `index.mjs` 两个绝对路径。只有用户批准的模型任务才用来核验真实模型回执。
