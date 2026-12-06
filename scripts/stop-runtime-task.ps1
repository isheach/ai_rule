#Requires -Version 5.1
param(
    [Parameter(Mandatory)][string]$RuntimeConfig,
    [Parameter(Mandatory)][ValidateRange(1,2147483647)][int]$ExpectedPid,
    [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$config = (Get-Item -LiteralPath $RuntimeConfig).FullName
$settings = Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
$port = if ($null -eq $settings.port) { 47831 } else { $settings.port }
if ($port -isnot [ValueType] -or $port -lt 1024 -or $port -gt 65535 -or $port -ne [Math]::Truncate($port)) { throw 'Invalid runtime port.' }
$task = Get-ScheduledTask -TaskName ('AiRuleDshRuntime-' + $port) -TaskPath '\'
$actions = @($task.Actions)
if ($actions.Count -ne 1 -or (Split-Path -Leaf $actions[0].Execute) -ine 'DshRuntimeTaskHost.exe' -or
    $actions[0].Arguments -notmatch '^"(?<node>[^"\r\n]+)" "(?<daemon>[^"\r\n]+)" "(?<config>[^"\r\n]+)"$' -or
    $Matches.config -ine $config) { throw 'The registered task is not the background host for this config.' }
$expectedNode = $Matches.node
$expectedDaemon = $Matches.daemon
$expectedChildArguments = '"{0}" --config "{1}" --supervised' -f $expectedDaemon,$config
$listener = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
$child = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ExpectedPid)
if ($listener.Count -ne 1 -or $listener[0].LocalAddress -ne '127.0.0.1' -or $listener[0].OwningProcess -ne $ExpectedPid -or
    !$child -or $child.ExecutablePath -ine $expectedNode -or
    $child.CommandLine.IndexOf($expectedChildArguments, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
    throw 'The expected runtime is not the sole listener for this config.'
}
$supervisor = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $child.ParentProcessId)
if (!$supervisor -or $supervisor.ExecutablePath -ine $actions[0].Execute -or $supervisor.SessionId -ne $child.SessionId -or
    $supervisor.CommandLine.IndexOf($actions[0].Arguments, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
    throw 'The daemon is not owned by the registered host.'
}
$request = if ($VerifyOnly) { '--check-stop' } else { '--stop' }
$result = Start-Process -FilePath $actions[0].Execute -ArgumentList @($request, $supervisor.ProcessId) -WindowStyle Hidden -Wait -PassThru
if ($result.ExitCode -ne 0) { throw 'The active user-owned stop channel is unavailable.' }
[pscustomobject]@{pid=$ExpectedPid;supervisorPid=$supervisor.ProcessId;verified=$true;stopRequested=!$VerifyOnly}
