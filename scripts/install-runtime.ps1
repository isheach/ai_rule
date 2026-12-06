#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$RuntimeConfig,
    [switch]$Initialize,
    [switch]$Start
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess) {
    throw 'The runtime task must be installed in 64-bit PowerShell on the target Windows computer.'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run the runtime task installer in the ordinary Windows session that runs Codex, not from an elevated console.'
    }
    $callerSid = $identity.User.Value
}
finally { $identity.Dispose() }

function Get-RealLocalPath([string]$Location, [switch]$Directory) {
    if (-not [IO.Path]::IsPathRooted($Location)) { throw 'Runtime paths must be absolute.' }
    $absolute = [IO.Path]::GetFullPath($Location)
    if ($absolute -notmatch '^[A-Za-z]:[\\/]') { throw 'Runtime paths must use a local drive.' }
    $item = Get-Item -LiteralPath $absolute -Force
    if ([bool]$item.PSIsContainer -ne [bool]$Directory) { throw 'A runtime path has an unexpected file type.' }
    $ancestor = $item
    while ($null -ne $ancestor) {
        if (($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw 'Runtime task paths cannot use reparse points.'
        }
        $ancestor = if ($ancestor -is [IO.DirectoryInfo]) { $ancestor.Parent } else { $ancestor.Directory }
    }
    return $item.FullName
}

function Get-AbsoluteLocalPath([string]$Location) {
    if (-not [IO.Path]::IsPathRooted($Location)) { throw 'Runtime paths must be absolute.' }
    $absolute = [IO.Path]::GetFullPath($Location)
    if ($absolute -notmatch '^[A-Za-z]:[\\/]') { throw 'Runtime paths must use a local drive.' }
    return $absolute
}

function Is-SameOrBelow([string]$Root, [string]$Candidate) {
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
    $candidateFull = [IO.Path]::GetFullPath($Candidate).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
    return $candidateFull.Equals($rootFull, [StringComparison]::OrdinalIgnoreCase) -or
        $candidateFull.StartsWith($rootFull + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
        $candidateFull.StartsWith($rootFull + [IO.Path]::AltDirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
}

function Assert-ExistingPathChain([string]$Location) {
    $current = [IO.Path]::GetFullPath($Location)
    while ($null -ne $current -and (Test-Path -LiteralPath $current)) {
        $item = Get-Item -LiteralPath $current -Force
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw 'Runtime state paths cannot use reparse points.'
        }
        $parent = [IO.Path]::GetDirectoryName($current)
        if ($parent -eq $current) { break }
        $current = $parent
    }
}

function New-PrivateDirectorySecurity([string]$Sid) {
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetOwner([Security.Principal.SecurityIdentifier]::new($Sid))
    $security.SetAccessRuleProtection($true, $false)
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    foreach ($allowedSid in @($Sid, 'S-1-5-18', 'S-1-5-32-544')) {
        $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($allowedSid), 'FullControl', $inherit, 'None', 'Allow'))
    }
    return $security
}

function Assert-PrivateStateDirectory([string]$Location, [string]$Sid) {
    $item = Get-Item -LiteralPath $Location -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'Runtime state must be a real directory without a reparse point.'
    }
    $acl = Get-Acl -LiteralPath $Location
    if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $Sid) {
        throw 'Existing runtime state has an unrelated or inherited ACL. It was left unchanged; secure or relocate it explicitly before installing the task.'
    }
    $expected = @($Sid, 'S-1-5-18', 'S-1-5-32-544') | Sort-Object -Unique
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne $expected.Count) {
        throw 'Existing runtime state has extra or missing ACL entries. It was left unchanged.'
    }
    foreach ($sidValue in $expected) {
        $matches = @($rules | Where-Object {
            $_.IdentityReference.Value -ceq $sidValue -and
            $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
            ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl -and
            $_.InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' -and
            $_.PropagationFlags -eq [Security.AccessControl.PropagationFlags]::None
        })
        if ($matches.Count -ne 1) { throw 'Existing runtime state has an unexpected ACL entry. It was left unchanged.' }
    }
}

function Ensure-PrivateStateDirectory([string]$Location, [string]$Sid) {
    $target = Get-AbsoluteLocalPath $Location
    Assert-ExistingPathChain $target
    $missing = New-Object 'System.Collections.Generic.List[string]'
    $cursor = $target
    while (-not (Test-Path -LiteralPath $cursor)) {
        $missing.Insert(0, $cursor)
        $parent = [IO.Path]::GetDirectoryName($cursor)
        if ([string]::IsNullOrEmpty($parent) -or $parent -eq $cursor) { throw 'Could not resolve the runtime state parent directory.' }
        $cursor = $parent
    }
    $existingParent = Get-RealLocalPath $cursor -Directory
    $security = New-PrivateDirectorySecurity $Sid
    foreach ($directory in $missing) {
        if ($PSVersionTable.PSEdition -eq 'Core') {
            [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($directory), $security)
        } else {
            $null = [IO.Directory]::CreateDirectory($directory, $security)
        }
        Assert-PrivateStateDirectory $directory $Sid
    }
    Assert-PrivateStateDirectory $target $Sid
}

function Get-TaskUserSid([string]$UserId) {
    try { return [Security.Principal.SecurityIdentifier]::new($UserId).Value }
    catch {
        try { return ([Security.Principal.NTAccount]::new($UserId)).Translate([Security.Principal.SecurityIdentifier]).Value }
        catch { return $null }
    }
}

function Assert-TaskDefinition([object]$Task, [string]$Name, [string]$Executable, [string]$Arguments, [string]$WorkingDirectory, [string]$Sid) {
    if ($null -eq $Task -or $Task.TaskName -cne $Name -or $Task.TaskPath -cne '\') {
        throw 'The existing runtime task has an unexpected identity.'
    }
    $actions = @($Task.Actions)
    if ($actions.Count -ne 1 -or [IO.Path]::GetFullPath([string]$actions[0].Execute) -ine $Executable -or
        [string]$actions[0].Arguments -cne $Arguments -or [IO.Path]::GetFullPath([string]$actions[0].WorkingDirectory) -ine $WorkingDirectory) {
        throw 'The existing runtime task action differs from the reviewed runtime command.'
    }
    if ((Get-TaskUserSid ([string]$Task.Principal.UserId)) -cne $Sid -or
        [string]$Task.Principal.LogonType -notin @('Interactive', 'InteractiveToken') -or
        [string]$Task.Principal.RunLevel -ne 'Limited') {
        throw 'The runtime task must run as the current interactive user without elevation.'
    }
    $hasTriggers = $null -ne $Task.Triggers -and @($Task.Triggers).Count -gt 0
    # The battery-start switch is exposed as its inverse in the resulting CIM settings.
    if ($hasTriggers -or -not $Task.Settings.Enabled -or -not $Task.Settings.AllowDemandStart -or
        $Task.Settings.StartWhenAvailable -or $Task.Settings.RunOnlyIfIdle -or $Task.Settings.WakeToRun -or
        $Task.Settings.DisallowStartIfOnBatteries -ne $false -or $Task.Settings.StopIfGoingOnBatteries -or
        [string]$Task.Settings.MultipleInstances -notin @('IgnoreNew', '2') -or [string]$Task.Settings.ExecutionTimeLimit -ne 'PT0S') {
        throw 'The runtime task must be demand-only, have no time limit or triggers, and ignore duplicate starts.'
    }
}

$configFile = Get-RealLocalPath $RuntimeConfig
if ((Get-Item -LiteralPath $configFile).Length -gt 32000) { throw 'Runtime config exceeds its size limit.' }
$bytes = [IO.File]::ReadAllBytes($configFile)
$encoding = [Text.UTF8Encoding]::new($false, $true)
try { $configText = $encoding.GetString($bytes).TrimStart([char]0xFEFF) } catch { throw 'Runtime config must use strict UTF-8.' }
finally { [Array]::Clear($bytes, 0, $bytes.Length) }
try { $config = ConvertFrom-Json -InputObject $configText -ErrorAction Stop } catch { throw 'Runtime config must contain valid JSON.' }
if ($null -eq $config -or $config -is [array] -or $null -eq $config.PSObject.Properties['pool_config'] -or
    $null -eq $config.PSObject.Properties['state_dir']) {
    throw 'Runtime config must contain absolute pool_config and state_dir paths.'
}
$port = 47831
if ($null -ne $config.PSObject.Properties['port']) {
    if (($config.port -isnot [int] -and $config.port -isnot [long]) -or [long]$config.port -lt 1024 -or [long]$config.port -gt 65535) {
        throw 'Runtime config port must be an integer from 1024 to 65535.'
    }
    $port = [int]$config.port
}
$poolFile = Get-RealLocalPath ([string]$config.pool_config)
$poolBytes = [IO.File]::ReadAllBytes($poolFile)
try { $poolText = $encoding.GetString($poolBytes).TrimStart([char]0xFEFF) } catch { throw 'Pool config must use strict UTF-8.' }
finally { [Array]::Clear($poolBytes, 0, $poolBytes.Length) }
try { $pool = ConvertFrom-Json -InputObject $poolText -ErrorAction Stop } catch { throw 'Pool config must contain valid JSON.' }
if ($null -eq $pool -or $pool -is [array] -or $null -eq $pool.PSObject.Properties['workspace_root']) {
    throw 'Pool config must contain an absolute workspace_root.'
}
$workspace = Get-RealLocalPath ([string]$pool.workspace_root) -Directory
$protectedRoots = @($workspace, (Get-RealLocalPath ([string]$pool.pool_root) -Directory))
if ($null -ne $pool.PSObject.Properties['context_dir'] -and $pool.context_dir) {
    $protectedRoots += (Get-RealLocalPath ([string]$pool.context_dir) -Directory)
}
$stateDirectory = Get-AbsoluteLocalPath ([string]$config.state_dir)
foreach ($protectedRoot in $protectedRoots) {
    if ((Is-SameOrBelow $protectedRoot $stateDirectory) -or (Is-SameOrBelow $stateDirectory $protectedRoot)) {
        throw 'Runtime state must be physically separate from the workspace, pool root, and context directory.'
    }
}
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if ($null -ne $config.PSObject.Properties['recovery_dir']) {
    $recoveryDirectory = Get-AbsoluteLocalPath ([string]$config.recovery_dir)
    $recoveryExclusions = $protectedRoots + @($stateDirectory, (Split-Path -Parent $configFile), $repo)
    foreach ($protectedRoot in $recoveryExclusions) {
        if ((Is-SameOrBelow $protectedRoot $recoveryDirectory) -or (Is-SameOrBelow $recoveryDirectory $protectedRoot)) {
            throw 'The private recovery directory must be outside runtime, program and workspace directories.'
        }
    }
    Ensure-PrivateStateDirectory $recoveryDirectory $callerSid
}
Ensure-PrivateStateDirectory $stateDirectory $callerSid

$nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
$node = Get-RealLocalPath $nodeCommand.Source
# Capture native output to completion before selecting its first line.
$nodeVersionOutput = @(& $node --version 2>$null)
$nodeVersionExitCode = $LASTEXITCODE
$nodeVersion = $nodeVersionOutput | Select-Object -First 1
if ($nodeVersionExitCode -ne 0 -or $nodeVersion -notmatch '^v([0-9]+)\.' -or [int]$Matches[1] -lt 22) {
    throw 'The runtime task requires Node.js 22 or later.'
}
$daemon = Get-RealLocalPath (Join-Path $repo 'bridges\runtime\daemon.mjs')
$runtimeHostFile = Join-Path $repo 'dist\DshRuntimeTaskHost.exe'
if (!(Test-Path -LiteralPath $runtimeHostFile -PathType Leaf)) {
    & (Join-Path $PSScriptRoot 'build-runtime-task-host.ps1') -Output $runtimeHostFile
}
$runtimeHost = Get-RealLocalPath $runtimeHostFile
$providers = $pool.PSObject.Properties['providers']
if ($providers -and $providers.Value) {
    $usesAntigravity = @('gemini','antigravity-claude') | Where-Object {
        $setting = $providers.Value.PSObject.Properties[$_]
        $setting -and $setting.Value -and
            (!$setting.Value.PSObject.Properties['enabled'] -or $setting.Value.enabled -ne $false)
    }
    if ($usesAntigravity -and !(Test-Path -LiteralPath (Join-Path $repo 'dist\AntigravityQuotaPty.exe') -PathType Leaf)) {
        & (Join-Path $PSScriptRoot 'build-antigravity-quota.ps1') | Out-Null
    }
}
$arguments = '"{0}" "{1}" "{2}"' -f $node, $daemon, $configFile
$taskName = 'AiRuleDshRuntime-{0}' -f $port
$action = New-ScheduledTaskAction -Execute $runtimeHost -Argument $arguments -WorkingDirectory $workspace
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $callerSid -LogonType Interactive -RunLevel Limited
$taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -StartWhenAvailable:$false -RunOnlyIfIdle:$false -WakeToRun:$false -DisallowDemandStart:$false
$definition = New-ScheduledTask -Action $action -Principal $taskPrincipal -Settings $taskSettings `
    -Description 'AI Rule DSH runtime, started on demand for the current interactive user.'

$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($null -eq $existing) {
    if ($Initialize) {
        $initializer = Get-RealLocalPath (Join-Path $repo 'bridges\runtime\cli.mjs')
        & $node $initializer initialize --config $configFile
        if ($LASTEXITCODE -ne 0) { throw 'Protected runtime initialization did not pass. No task was registered.' }
    }
    Register-ScheduledTask -TaskName $taskName -TaskPath '\' -InputObject $definition -ErrorAction Stop | Out-Null
    $existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction Stop
    Assert-TaskDefinition $existing $taskName $runtimeHost $arguments $workspace $callerSid
    Write-Output "Registered demand-only runtime task $taskName for SID $callerSid."
}
else {
    if (@($existing.Actions).Count -eq 1 -and $existing.Actions[0].Execute -ieq $node) {
        $legacyArguments = '"{0}" --config "{1}"' -f $daemon, $configFile
        Assert-TaskDefinition $existing $taskName $node $legacyArguments $workspace $callerSid
        if ([string]$existing.State -ne 'Ready') { throw 'Gracefully stop the running legacy runtime before upgrading its task.' }
        Set-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -ErrorAction Stop | Out-Null
        $existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction Stop
    }
    Assert-TaskDefinition $existing $taskName $runtimeHost $arguments $workspace $callerSid
    Write-Output "Verified existing demand-only runtime task $taskName for SID $callerSid."
}

if ($Start -and $existing.State -ne 'Running') {
    # Starting is an explicit separate step; registration has no boot or logon trigger.
    Start-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction Stop
    Write-Output "Requested start of $taskName. Runtime readiness is confirmed by the client's authenticated local handshake."
}
