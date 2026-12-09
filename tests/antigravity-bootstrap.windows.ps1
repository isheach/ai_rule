#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$homeDir = [Environment]::GetFolderPath('UserProfile')
$agy = Join-Path $homeDir 'AppData\Local\agy\bin\agy.exe'
if (!(Test-Path -LiteralPath $agy -PathType Leaf)) { throw 'This Windows fixture requires the official local AGY program; no login is used.' }
$python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$scratch = Join-Path ([IO.Path]::GetFullPath([IO.Path]::GetTempPath())) ('dsh-agy-bootstrap-fixture-' + [Guid]::NewGuid().ToString('N'))
$socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$socket.Start()
try { $port = $socket.LocalEndpoint.Port } finally { $socket.Stop() }
$taskName = "AiRuleDshRuntime-$port"
$privateParent = Join-Path $homeDir '.ai-rule-dsh'
$private = Join-Path $privateParent "$port"
if ($port -eq 47831 -or (Test-Path -LiteralPath $private) -or (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) {
    throw 'The test port is already in use.'
}

function Write-Json($Name, $Value) {
    [IO.File]::WriteAllText($Name, ($Value | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
}

$setup = Join-Path $repo 'scripts\enable-antigravity-follow.ps1'
$fixtureCreated = $false
$testChecks = 0
try {
    $workspace = Join-Path $scratch 'text-worker'; $poolRoot = Join-Path $scratch 'pool'
    $config = Join-Path $scratch 'settings'; $codex = Join-Path $scratch '.codex'
    $null = New-Item -Path $workspace,$poolRoot,$config,$codex -ItemType Directory
    $pool = Join-Path $config 'pool.json'; $runtime = Join-Path $config 'runtime.json'
    $codexConfig = Join-Path $codex 'config.toml'; $stub = Join-Path $scratch 'dsh.mjs'
    [IO.File]::WriteAllText($codexConfig, '# Test-only empty project registry')
    [IO.File]::WriteAllText($stub, 'process.exit(99);')
    $recovery = Join-Path $private 'recovery'
    Write-Json $pool @{ workspace_root=$workspace; pool_root=$poolRoot; dsh_entry=$stub;
        schedule_config=(Join-Path $repo 'config\offpeak.schedule.json'); runtime_config=$runtime; allow_write=$false }
    Write-Json $runtime @{ port=$port; pool_config=$pool; state_dir=(Join-Path $private 'state');
        recovery_dir=$recovery; central_codex=@{user_config=$codexConfig;python=$python} }
    & (Join-Path $repo 'scripts\install-runtime.ps1') -RuntimeConfig $runtime -Initialize | Out-Null
    $fixtureCreated = $true
    & (Join-Path $repo 'scripts\install-antigravity-text-worker.ps1') -WorkerDirectory $workspace | Out-Null

    $options = @{RuntimeConfig=$runtime; GeminiModel='gemini-test'; ClaudeModel='claude-sonnet-test'}
    $original = (Get-FileHash -LiteralPath $pool).Hash
    $marker = Join-Path $recovery 'agy-program-promotion.opt-in'
    $preview = & $setup @options | ConvertFrom-Json
    if ($preview.status -cne 'plan' -or !$preview.google_signed_program -or $preview.qualification -ne 'after-runtime-start' -or
        (Test-Path -LiteralPath $marker) -or (Get-FileHash -LiteralPath $pool).Hash -cne $original) { throw 'Unexpected preview state.' }
    $testChecks++
    & $setup @options -Apply | Out-Null
    if ($LASTEXITCODE -ne 1 -or (Test-Path -LiteralPath $marker) -or (Get-FileHash -LiteralPath $pool).Hash -cne $original) {
        throw 'Enrollment proceeded without explicit consent.'
    }
    $testChecks++
    & $setup @options -Proxy 'http://127.0.0.1:65536' | Out-Null
    if ($LASTEXITCODE -ne 1 -or (Test-Path -LiteralPath $marker) -or (Get-FileHash -LiteralPath $pool).Hash -cne $original) {
        throw 'An invalid proxy was accepted.'
    }
    $testChecks++
    $applied = & $setup @options -Apply -AcceptLocalLoginGeneration | ConvertFrom-Json
    if ($applied.status -cne 'enabled' -or $applied.existing_routes_preserved -or !(Test-Path -LiteralPath $marker) -or
        (Get-ScheduledTask -TaskName $taskName).State -ne 'Ready' -or (Test-Path -LiteralPath (Join-Path $recovery 'agy-verified-1.5.25\agy.exe'))) {
        throw 'The expected pending-qualification bootstrap was not established.'
    }
    $testChecks++
    $configModule = (Join-Path $repo 'bridges\runtime\config.mjs')
    & $node --input-type=module -e "import {pathToFileURL} from 'node:url'; const {loadRuntimeConfig}=await import(pathToFileURL(process.argv[1])); const {pool}=loadRuntimeConfig(process.argv[2]); if (!pool.providers.gemini.strictTextOnly || !pool.providers['antigravity-claude'].strictTextOnly || pool.allow_write) process.exit(2);" $configModule $runtime
    if ($LASTEXITCODE -ne 0) { throw 'The normal runtime loader rejected the installed configuration.' }
    $testChecks++
    $appliedHash = (Get-FileHash -LiteralPath $pool).Hash
    $repeat = & $setup @options -Apply -AcceptLocalLoginGeneration | ConvertFrom-Json
    if (!$repeat.existing_routes_preserved -or (Get-FileHash -LiteralPath $pool).Hash -cne $appliedHash) { throw 'The repeat application rewrote the provider configuration.' }
    $testChecks++
    $options.GeminiModel = 'gemini-different-test'
    & $setup @options -Apply -AcceptLocalLoginGeneration | Out-Null
    if ($LASTEXITCODE -ne 1 -or (Get-FileHash -LiteralPath $pool).Hash -cne $appliedHash) { throw 'An existing route was changed.' }
    $testChecks++
    [pscustomobject]@{passed=$testChecks; starting_real_runtime=$false; model_requests=0} | ConvertTo-Json -Compress
}
finally {
    if ($fixtureCreated) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }
    if ((Split-Path -Parent $private) -ieq $privateParent -and (Split-Path -Leaf $private) -ceq "$port" -and (Test-Path -LiteralPath $private)) {
        Remove-Item -LiteralPath $private -Recurse -Force
    }
    if ((Split-Path -Leaf $scratch) -match '^dsh-agy-bootstrap-fixture-[a-f0-9]{32}$' -and (Test-Path -LiteralPath $scratch)) {
        Remove-Item -LiteralPath $scratch -Recurse -Force
    }
}
