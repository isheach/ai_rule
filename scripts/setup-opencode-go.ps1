#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-f]{40}\z')][string]$ExpectedRevision,
    [switch]$Apply
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$os = [Environment]::OSVersion.VersionString
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess) {
    throw "This process is running on $os ($([IntPtr]::Size * 8)-bit). Run this first install in 64-bit Windows PowerShell on the target computer."
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this first install in the ordinary non-elevated Windows session that runs DSH. The script asks for UAC separately only with -Apply.'
    }
    $clientSid = $identity.User.Value
}
finally { $identity.Dispose() }
if ($clientSid -notmatch '\AS-1-(?:5-21|12-1)(?:-[0-9]+){4}\z') {
    throw 'The current Windows caller SID is not an ordinary user SID supported by the broker installer.'
}
Write-Host 'The installer verified an ordinary local Windows user.'

$framework = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -Name Release -ErrorAction SilentlyContinue
if (-not $framework -or $framework.Release -lt 528040) { throw 'The Windows Sol broker requires .NET Framework 4.8 or later.' }
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$git = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$helper = Join-Path $PSScriptRoot 'sol-setup.mjs'
$programs = [Environment]::GetFolderPath('ProgramFiles')
if ([string]::IsNullOrWhiteSpace($programs) -or -not [IO.Path]::IsPathRooted($programs) -or
    -not (Test-Path -LiteralPath $programs -PathType Container)) {
    throw 'The target Windows Program Files directory is unavailable.'
}
$brokerName = 'AiRuleSolBroker'
$brokerRoot = Join-Path $programs $brokerName
$brokerExe = Join-Path $brokerRoot 'SolBroker.exe'
$serviceRegistry = "HKLM:\SYSTEM\CurrentControlSet\Services\$brokerName"

$planArguments = @('opencode-go-install-plan', '--revision', $ExpectedRevision, '--git', $git,
    '--program-files', $programs)
$planOutput = & $node $helper @planArguments
if ($LASTEXITCODE -ne 0) { throw 'The OpenCode Go first-install preview failed.' }
try { $plan = ($planOutput -join "`n") | ConvertFrom-Json -ErrorAction Stop }
catch { throw 'The OpenCode Go first-install preview returned invalid JSON.' }
if ($null -eq $plan.status -or $plan.status.operation -cne 'InstallOpenCodeGo' -or
    $plan.status.revision -cne $ExpectedRevision.ToLowerInvariant() -or
    $plan.status.source_bundle_sha256 -notmatch '\A[0-9a-f]{64}\z' -or
    $null -eq $plan.status.source_files -or @($plan.status.source_files).Count -eq 0 -or
    [IO.Path]::GetFullPath([string]$plan.status.install_root) -ne [IO.Path]::GetFullPath($brokerRoot)) {
    throw 'The OpenCode Go first-install preview did not identify the reviewed operation, revision, source bundle, source list and install root.'
}

$brokerRootItem = Get-Item -LiteralPath $brokerRoot -Force -ErrorAction SilentlyContinue
$brokerExeItem = Get-Item -LiteralPath $brokerExe -Force -ErrorAction SilentlyContinue
$service = Get-Service -Name $brokerName -ErrorAction SilentlyContinue
$serviceState = 'NotInstalled'
if ($null -ne $service) {
    try { $serviceState = $service.Status.ToString() }
    finally { $service.Dispose() }
}
$serviceRegistered = $null -ne (Get-Item -LiteralPath $serviceRegistry -Force -ErrorAction SilentlyContinue)
$planPathPresent = ($plan.status.existing_broker.install_root_present -eq $true) -or
    ($plan.status.existing_broker.executable_present -eq $true)
$present = @(
    ($null -ne $brokerRootItem)
    ($null -ne $brokerExeItem)
    ($serviceState -cne 'NotInstalled')
    $serviceRegistered
    $planPathPresent
) -contains $true
$ready = $plan.status.existing_broker.ready -eq $true

$quotedEntry = "'{0}'" -f $PSCommandPath.Replace("'", "''")
$applyCommand = '& {0} -ExpectedRevision {1} -Apply' -f $quotedEntry, $ExpectedRevision
$existingSetup = Join-Path $PSScriptRoot 'setup-sol.ps1'
$quotedExistingSetup = "'{0}'" -f $existingSetup.Replace("'", "''")
$upgradePointer = '& {0} -ExpectedRevision {1} -EnableOpenCodeGo -Apply' -f $quotedExistingSetup, $ExpectedRevision
$applyState = if ($present -and $ready) {
    'no-op: the installed broker already reports the Go-specific local status pipe as ready. Apply leaves files, service, accounts and credentials unchanged.'
} elseif ($present) {
    'blocked: an existing broker path or service is present but its Go-specific local status is not ready. This first-install path never repairs, upgrades, restarts or removes it.'
} elseif ($Apply) {
    'available: no broker path or service is present; -Apply requests one UAC confirmation for the verified first install.'
} else {
    'preview only: no files, bundle, service, account or credential were changed.'
}

$preview = [ordered]@{
    operation = $plan.status.operation
    expected_revision = $plan.status.revision
    source_bundle_sha256 = $plan.status.source_bundle_sha256
    source_files = $plan.status.source_files
    install_root = $plan.status.install_root
    existing_broker_present = [bool]$present
    existing_service_state = $serviceState
    existing_service_registration = [bool]$serviceRegistered
    existing_broker_ready = [bool]$ready
    fresh_install_path = -not $present
    changed_files = $plan.status.changed_files
    policy = $plan.status.policy
    preview_side_effects = $false
    apply_state = $applyState
    apply_command = $applyCommand
    upgrade_pointer = if ($present) { $upgradePointer } else { $null }
}
$preview | ConvertTo-Json -Depth 8

if ($present) {
    if ($ready) {
        Write-Host 'The installed AiRuleSolBroker already reports the Go-specific local status pipe as ready. This first-install path left the service, files, accounts and credentials unchanged.'
        return
    }
    throw ("An existing AiRuleSolBroker path or service is present, but its Go-specific local status is not ready. This first-install path never repairs, upgrades, restarts or removes an existing broker. Use the existing installed-broker upgrade in its maintenance window: {0}" -f $upgradePointer)
}
if (-not $Apply) {
    Write-Host ('Preview only; no files, bundle, service, account or credential were changed. Apply after review with: {0}' -f $applyCommand)
    return
}
if (-not [Environment]::UserInteractive) { throw 'Run the OpenCode Go first install in a local interactive PowerShell window for UAC.' }

$transfer = Join-Path ([IO.Path]::GetTempPath()) ('ai-rule-opencode-go-install-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -Path $transfer -ItemType Directory
$bundle = Join-Path $transfer 'broker-source.json'
$lock = $null
try {
    $acl = Get-Acl -LiteralPath $transfer
    $admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($admins, 'ReadAndExecute',
        'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath $transfer -AclObject $acl
    $elevationArguments = @('opencode-go-install-elevation', '--revision', $ExpectedRevision, '--git', $git,
        '--program-files', $programs, '--bundle-path', $bundle, '--client-sid', $clientSid)
    $encoded = & $node $helper @elevationArguments
    $encodedText = ($encoded -join '').Trim()
    if ($LASTEXITCODE -ne 0 -or $encodedText -notmatch '\A[A-Za-z0-9+/]+={0,2}\z') {
        throw 'The reviewed OpenCode Go first-install elevation command could not be prepared.'
    }
    $lock = [IO.File]::Open($bundle, 'Open', 'Read', 'Read')
    $powershell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    Write-Host 'Approve UAC to install the verified AiRuleSolBroker with OpenCode Go capability, its policy and its service registration. No API key, account, Sol/Terra/Luna API role, Codex registration or WorkBuddy configuration is requested or changed.'
    $elevated = Start-Process -FilePath $powershell -WorkingDirectory ([Environment]::SystemDirectory) `
        -ArgumentList @('-NoLogo', '-NoProfile', '-EncodedCommand', $encodedText) -Verb RunAs -PassThru -Wait
    try {
        if ($elevated.ExitCode -ne 0) {
            throw 'The elevated OpenCode Go first install did not complete. Review its local message; no partial success is assumed.'
        }
    }
    finally { $elevated.Dispose() }
}
finally {
    if ($null -ne $lock) { $lock.Dispose() }
    [IO.File]::Delete($bundle)
    [IO.Directory]::Delete($transfer, $false)
}

$final = $null
$lastStatusError = $null
for ($attempt = 1; $attempt -le 5; $attempt++) {
    if ($attempt -gt 1) { Start-Sleep -Milliseconds 500 }
    try {
        $statusOutput = & $node $helper @planArguments
        if ($LASTEXITCODE -ne 0) {
            $lastStatusError = 'the read-only status preview failed'
            continue
        }
        $status = ($statusOutput -join "`n") | ConvertFrom-Json -ErrorAction Stop
        if ($status.status.existing_broker.executable_present -eq $true -and
            $status.status.existing_broker.ready -eq $true) {
            $final = $status
            break
        }
        $lastStatusError = 'the Go-specific local status pipe did not report ready'
    }
    catch { $lastStatusError = $_.Exception.Message }
}
if ($null -eq $final) {
    throw ("The elevated OpenCode Go first install exited successfully, but final local verification failed: {0}. No service restart, file repair, API call, account or credential change was attempted." -f $lastStatusError)
}
Write-Host ("The OpenCode Go first install completed and the Go-specific local status pipe reports ready. Install root: {0}. No API key or account was configured, and no API readiness was checked." -f $final.status.install_root)
