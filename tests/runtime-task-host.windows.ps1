#Requires -Version 5.1
param([switch]$NoInteractiveTaskLaunch)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$name = 'dsh-runtime-task-fixture-' + [guid]::NewGuid().ToString('N')
$scratch = Join-Path $base $name
$utf8 = New-Object Text.UTF8Encoding($false)
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$hostExe = Join-Path $repo 'dist\DshRuntimeTaskHost.exe'
$daemon = Join-Path $repo 'bridges\runtime\daemon.mjs'
$client = Join-Path $repo 'bridges\runtime\client.mjs'
$installer = Join-Path $repo 'scripts\install-runtime.ps1'
$stopper = Join-Path $repo 'scripts\stop-runtime-task.ps1'
$desktopInstaller = Join-Path $repo 'scripts\install-desktop-launcher.ps1'
$textWorkerInstaller = Join-Path $repo 'scripts\install-antigravity-text-worker.ps1'
$directHosts = New-Object 'System.Collections.Generic.List[System.Diagnostics.Process]'

function Wait-For([scriptblock]$Condition, [string]$Label = 'transition') {
    foreach ($i in 1..60) {
        if (& $Condition) { return }
        Start-Sleep -Milliseconds 150
    }
    $states = ($directHosts | ForEach-Object { if ($_.HasExited) { $_.ExitCode } else { 'running' } }) -join ','
    throw "Timed out waiting for isolated DSH $Label. Direct hosts: $states"
}

function Read-Child {
    try { $pings = & $node $probe $client $runtime 'ping' 2>$null } catch { return }
    if ($LASTEXITCODE -ne 0) { return }
    return ($pings | ConvertFrom-Json).pid
}

function Start-DirectHost {
    $arguments = '"{0}" "{1}" "{2}"' -f $node,$daemon,$runtime
    $hostProcess = Start-Process -FilePath $hostExe -ArgumentList $arguments -WindowStyle Hidden -PassThru
    $directHosts.Add($hostProcess)
    return $hostProcess
}

function Assert-Background([int]$ChildId) {
    $child = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ChildId)
    $supervisor = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $child.ParentProcessId)
    if ($child.ExecutablePath -ine $node -or $supervisor.ExecutablePath -ine $hostExe -or $child.CommandLine -notlike '*--supervised') {
        throw 'The scheduled runtime is not owned by the native background host.'
    }
    if ((Get-Process -Id $ChildId).MainWindowHandle -ne [IntPtr]::Zero -or (Get-Process -Id $supervisor.ProcessId).MainWindowHandle -ne [IntPtr]::Zero) {
        throw 'A visible runtime or supervisor window was detected.'
    }
    return $supervisor.ProcessId
}

New-Item -Path $scratch -ItemType Directory | Out-Null
$installed = $false
try {
    $probeSocket = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback, 0)
    $probeSocket.Start()
    $port = $probeSocket.LocalEndpoint.Port
    $probeSocket.Stop()
    if ($port -eq 47831) { throw 'The production port cannot be used in the fixture.' }
    $taskName = 'AiRuleDshRuntime-' + $port
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw 'An unrelated task already uses the selected test port.' }
    $workspace=Join-Path $scratch ('approved project ' + [char]0x9879); $poolRoot=Join-Path $scratch 'pool'
    $configs=Join-Path $scratch 'settings'; $state=Join-Path $scratch 'state'; $recovery=Join-Path $scratch 'recovery'
    New-Item -Path $workspace,$poolRoot,$configs -ItemType Directory | Out-Null
    $pool=Join-Path $configs 'pool.local.json'; $runtime=Join-Path $configs 'runtime.local.json'; $probe=Join-Path $scratch 'probe.mjs'
    $stub=Join-Path $scratch 'worker.mjs'; [IO.File]::WriteAllText($stub,'process.exit(98);',$utf8)
    [IO.File]::WriteAllText($pool,(@{workspace_root=$workspace;pool_root=$poolRoot;dsh_entry=$stub;
        schedule_config=(Join-Path $repo 'config\offpeak.schedule.json');allow_write=$false}|ConvertTo-Json),$utf8)
    [IO.File]::WriteAllText($runtime,(@{port=$port;pool_config=$pool;state_dir=$state;recovery_dir=$recovery;legacy_instances=@()}|ConvertTo-Json),$utf8)
    [IO.File]::WriteAllText($probe,@'
import { pathToFileURL } from 'node:url';
const { RuntimeClient } = await import(pathToFileURL(process.argv[2]));
const client = new RuntimeClient(process.argv[3]);
console.log(JSON.stringify(await (process.argv[4] === 'start' ? client.start() : client.ping())));
'@,$utf8)
    & $installer -RuntimeConfig $runtime -Initialize | Out-Null
    $installed = $true
    $tokenFile = Join-Path $state 'local-client.json'
    $stateFile = Join-Path $state 'state.json'
    $backup = Join-Path $recovery 'runtime-checkpoint.json'
    $identity = (Get-FileHash -LiteralPath $tokenFile).Hash
    $checkpointHash = (Get-FileHash -LiteralPath $backup).Hash

    $profile = & $textWorkerInstaller -WorkerDirectory $workspace
    if ((& $textWorkerInstaller -WorkerDirectory $workspace) -cne $profile -or
        (Get-FileHash -LiteralPath $profile).Hash -ne (Get-FileHash -LiteralPath (Join-Path $repo 'bridges\provider\antigravity\ai-rule-worker-text.md')).Hash) {
        throw 'Antigravity profile installation is not repeatable.'
    }
    $shortcutFile = Join-Path $scratch 'fixture desktop launcher.lnk'
    & $desktopInstaller -RuntimeConfig $runtime -ShortcutPath $shortcutFile | Out-Null
    $shortcutDigest = (Get-FileHash -LiteralPath $shortcutFile).Hash
    & $desktopInstaller -RuntimeConfig $runtime -ShortcutPath $shortcutFile | Out-Null
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutFile)
    if ((Get-FileHash -LiteralPath $shortcutFile).Hash -cne $shortcutDigest -or
        $shortcut.TargetPath -ine (Join-Path $repo 'dist\DSH Console.exe') -or
        $shortcut.Arguments -cne ('--start-runtime --config "{0}"' -f $runtime)) { throw 'Managed desktop launcher is not repeatable.' }

    $registered = Get-ScheduledTask -TaskName $taskName
    if (@($registered.Actions).Count -ne 1 -or $registered.Actions[0].Execute -ine $hostExe -or $registered.Settings.MultipleInstances.ToString() -ne 'IgnoreNew') {
        throw 'The installed fixture task is not demand-only under the native host.'
    }
    if ((Get-ScheduledTask -TaskName $taskName).State -ne 'Ready') { throw 'Fresh install started the test before invoking the desktop entry.' }
    # A disposable CI account may have no interactive Windows session for Task Scheduler.
    if ($NoInteractiveTaskLaunch) { $firstDirect = Start-DirectHost; Wait-For { Read-Child } 'initial authenticated direct startup' }
    $trace = Join-Path $scratch 'desktop.stderr'
    $launch = Start-Process -FilePath $shortcut.TargetPath -ArgumentList ($shortcut.Arguments + ' --probe') -WindowStyle Hidden -Wait -PassThru -RedirectStandardError $trace
    if ($launch.ExitCode -ne 0) { throw ('The configured desktop launcher could not cold-start and authenticate: ' + (Get-Content -LiteralPath $trace -Raw)) }
    Wait-For { Read-Child }
    $first = Read-Child
    $firstHost = Assert-Background $first
    if ($NoInteractiveTaskLaunch) {
        $duplicate = Start-DirectHost
        if (!$duplicate.WaitForExit(8000) -or $duplicate.ExitCode -ne 0) { throw 'Duplicate isolated host did not yield the port.' }
    } else { Start-ScheduledTask -TaskName $taskName }
    if ((Read-Child) -ne $first -or (Assert-Background $first) -ne $firstHost) { throw 'Duplicate demand start changed the runtime.' }
    $dry = & $stopper -RuntimeConfig $runtime -ExpectedPid $first -VerifyOnly
    if (!$dry.verified -or $dry.stopRequested -or (Read-Child) -ne $first) { throw 'Dry checking the stop channel affected the live child.' }
    $stop = & $stopper -RuntimeConfig $runtime -ExpectedPid $first
    if (!$stop.stopRequested -or $stop.supervisorPid -ne $firstHost) { throw 'The authorized graceful stop event was not accepted.' }
    Wait-For { !(Get-Process -Id $first -ErrorAction SilentlyContinue) -and !(Get-Process -Id $firstHost -ErrorAction SilentlyContinue) -and
        (Get-ScheduledTask -TaskName $taskName).State -eq 'Ready' }
    $exit = if ($NoInteractiveTaskLaunch) { $firstDirect.ExitCode } else { (Get-ScheduledTaskInfo -TaskName $taskName).LastTaskResult }
    if ($exit -ne 0) { throw 'The graceful runtime exit did not propagate success.' }
    # Reproduce the previous public task action while stopped; never launch a visible legacy console.
    $old = New-ScheduledTaskAction -Execute $node -Argument ('"{0}" --config "{1}"' -f $daemon,$runtime) -WorkingDirectory $workspace
    Set-ScheduledTask -TaskName $taskName -Action $old | Out-Null
    & $installer -RuntimeConfig $runtime | Out-Null
    & $installer -RuntimeConfig $runtime | Out-Null
    if ((Get-ScheduledTask -TaskName $taskName).Actions[0].Execute -ine $hostExe -or
        (Get-FileHash -LiteralPath $backup).Hash -cne $checkpointHash) { throw 'Legacy upgrade changed protected data or missed the new host.' }
    [IO.File]::Move($tokenFile, (Join-Path $scratch 'local-client.before'))
    [IO.File]::Move($stateFile, (Join-Path $scratch 'state.before'))
    if ($NoInteractiveTaskLaunch) {
        $null = Start-DirectHost
        Wait-For { Read-Child }
        $second = Read-Child
    } else { $second = (& $node $probe $client $runtime 'start' | ConvertFrom-Json).pid }
    if (!$second -or $second -eq $first -or (Get-FileHash -LiteralPath $tokenFile).Hash -cne $identity -or
        (Get-FileHash -LiteralPath $stateFile).Hash -cne (Get-FileHash -LiteralPath (Join-Path $scratch 'state.before')).Hash) {
        throw 'Demand startup did not recover the original isolated pair.'
    }
    $secondHost = Assert-Background $second
    if ($NoInteractiveTaskLaunch) { Stop-Process -Id $secondHost } else { Stop-ScheduledTask -TaskName $taskName }
    Wait-For { !(Get-Process -Id $second -ErrorAction SilentlyContinue) -and !(Get-Process -Id $secondHost -ErrorAction SilentlyContinue) -and
        @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue).Count -eq 0 }
    [ordered]@{nativeNoWindows=$true;authenticated=$true;duplicateStartIgnored=$true;gracefulExit=$true;readOnlyStopChannelCheck=$true;
        cleanProtectedInstall=$true;registeredInteractiveTask=$true;desktopColdStart=!$NoInteractiveTaskLaunch;desktopAuthenticated=$true;
        idempotentWorkerProfileAndShortcut=$true;legacyActionUpgrade=$true;pairedRecoveryWithSameIdentity=$true;hostStopLeavesNoChild=$true;
        usedInteractiveTaskLaunch=!$NoInteractiveTaskLaunch} | ConvertTo-Json
} finally {
    foreach ($fixtureHost in $directHosts) {
        if (!$fixtureHost.HasExited) { $fixtureHost.Kill(); $null = $fixtureHost.WaitForExit(3000) }
        $fixtureHost.Dispose()
    }
    if ($installed) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    $dir = Get-Item -LiteralPath $scratch -Force
    if ($dir.FullName -cne [IO.Path]::Combine($base,$name) -or $dir.Name -notmatch '^dsh-runtime-task-fixture-[a-f0-9]{32}$' -or $dir.LinkType) {
        throw 'Temporary task files could not be verified for removal.'
    }
    Remove-Item -LiteralPath $dir.FullName -Recurse
}
