#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$RuntimeConfig,
    [Parameter(Mandatory)][ValidatePattern('^gemini-[a-z0-9_.:-]{1,110}$')][string]$GeminiModel,
    [Parameter(Mandatory)][ValidatePattern('^claude-[a-z0-9][a-z0-9_.:-]{0,110}$')][string]$ClaudeModel,
    [string]$Proxy,
    [switch]$EnableNativeTools,
    [switch]$Apply,
    [switch]$AcceptLocalLoginGeneration
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$repo = Split-Path -Parent $PSScriptRoot

function Get-PhysicalItem([string]$Location, [switch]$Directory) {
    if ($Location -notmatch '^[A-Za-z]:[\\/]') { throw 'LOCAL_PATH_REQUIRED' }
    $item = Get-Item -LiteralPath ([IO.Path]::GetFullPath($Location)) -Force
    if ([bool]$item.PSIsContainer -ne [bool]$Directory) { throw 'WRONG_FILE_TYPE' }
    $current = $item
    while ($null -ne $current) {
        if ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'REPARSE_PATH_REJECTED' }
        $current = if ($current -is [IO.DirectoryInfo]) { $current.Parent } else { $current.Directory }
    }
    return $item
}

function Assert-PrivateRecovery([string]$Location, [string]$Sid, [switch]$Root) {
    $directory = Get-PhysicalItem $Location -Directory
    $acl = Get-Acl -LiteralPath $directory.FullName
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $Sid -or
        ($Root -and !$acl.AreAccessRulesProtected)) { throw 'RECOVERY_ACL_UNVERIFIED' }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $allowed = @($Sid, 'S-1-5-18', 'S-1-5-32-544') | Sort-Object -Unique
    if ($rules.Count -ne $allowed.Count) { throw 'RECOVERY_ACL_UNVERIFIED' }
    foreach ($entry in $allowed) {
        if (@($rules | Where-Object {
            $_.IdentityReference.Value -ceq $entry -and
            $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
            $_.FileSystemRights -eq [Security.AccessControl.FileSystemRights]::FullControl -and
            $_.InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' -and
            $_.PropagationFlags -eq [Security.AccessControl.PropagationFlags]::None
        }).Count -ne 1) { throw 'RECOVERY_ACL_UNVERIFIED' }
    }
}

function Assert-Stopped([int]$Port, [string]$RuntimeFile) {
    $scheduled = Get-ScheduledTask -TaskName "AiRuleDshRuntime-$Port" -TaskPath '\' -ErrorAction SilentlyContinue
    if (!$scheduled -or $scheduled.State -ne 'Ready') { throw 'INITIALIZED_STOPPED_RUNTIME_REQUIRED' }
    $actions = @($scheduled.Actions)
    $expectedArguments = ' "{0}" "{1}"' -f (Join-Path $repo 'bridges\runtime\daemon.mjs'), $RuntimeFile
    if ($actions.Count -ne 1 -or $actions[0].Execute -ine (Join-Path $repo 'dist\DshRuntimeTaskHost.exe') -or
        !([string]$actions[0].Arguments).EndsWith($expectedArguments, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'REGISTERED_RUNTIME_MISMATCH'
    }
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if (@($listeners | Where-Object Port -eq $Port).Count) { throw 'RUNTIME_ALREADY_LISTENING' }
}

function Read-LocalJson([IO.FileInfo]$File) {
    if ($File.Length -gt 65536) { throw 'CONFIG_SIZE_REJECTED' }
    $bytes = [IO.File]::ReadAllBytes($File.FullName)
    $value = $utf8.GetString($bytes).TrimStart([char]0xfeff) | ConvertFrom-Json -ErrorAction Stop
    if ($value -isnot [pscustomobject]) { throw 'INVALID_LOCAL_CONFIGURATION' }
    return @{ value = $value; bytes = $bytes }
}

function Get-OptionalProperty($Value, [string]$Name) {
    $property = $Value.PSObject.Properties[$Name]
    if ($property) { return $property.Value }
    return $null
}

function Assert-CompatibleProvider($Entry, [string]$Model, [string]$Executable, [string]$ApprovedProxy) {
    if ($Entry -isnot [pscustomobject] -or $Entry.enabled -ne $true -or $Entry.strictTextOnly -ne $true -or
        $Entry.requireUsageConsent -ne $true -or $Entry.executable -ine $Executable -or $Entry.model -cne $Model -or
        $Entry.version -cne '1.5.25' -or $Entry.models -cnotcontains $Model -or
        $Entry.capabilities.readOnly -ne $false -or $Entry.capabilities.workspaceWrite -ne $false -or
        $Entry.capabilities.commands -ne $false -or [string]$Entry.proxy -cne $ApprovedProxy) {
        throw 'EXISTING_PROVIDER_CONFIGURATION_PRESERVED'
    }
}

function Test-OptIn([string]$Location, [string]$Expected) {
    if (!(Test-Path -LiteralPath $Location)) { return $false }
    $file = Get-PhysicalItem $Location
    if ($file.Length -ne $Expected.Length -or [IO.File]::ReadAllText($file.FullName, $utf8) -cne $Expected) {
        throw 'EXISTING_OPT_IN_MARKER_PRESERVED'
    }
    return $true
}

function Write-OptIn([string]$Location, [string]$Expected) {
    if (Test-OptIn $Location $Expected) { return }
    $staging = Join-Path ([IO.Path]::GetDirectoryName($Location)) ('.agy-setup-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $stream = [IO.File]::Open($staging, 'CreateNew', 'Write', 'None')
        try { $bytes = $utf8.GetBytes($Expected); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
        finally { $stream.Dispose() }
        [IO.File]::Move($staging, $Location)
    }
    finally { if (Test-Path -LiteralPath $staging) { [IO.File]::Delete($staging) } }
}

function Set-PoolConfiguration([IO.FileInfo]$File, $Original, $Configuration) {
    $staging = Join-Path $File.DirectoryName ('.agy-setup-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $bytes = $utf8.GetBytes(($Configuration | ConvertTo-Json -Depth 30) + [Environment]::NewLine)
    if ($bytes.Length -gt 65536) { throw 'CONFIG_SIZE_REJECTED' }
    try {
        $stream = [IO.File]::Open($staging, 'CreateNew', 'Write', 'None')
        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
        finally { $stream.Dispose() }
        if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($File.FullName)) -cne [Convert]::ToBase64String($Original)) {
            throw 'POOL_CONFIGURATION_CHANGED'
        }
        [IO.File]::Replace($staging, $File.FullName, [NullString]::Value)
    }
    finally { if (Test-Path -LiteralPath $staging) { [IO.File]::Delete($staging) } }
}

try {
    if ($Apply -and !$AcceptLocalLoginGeneration) { throw 'LOGIN_GENERATION_CONSENT_REQUIRED' }
    if ($GeminiModel -cnotmatch '^gemini-[a-z0-9_.:-]{1,110}$' -or $ClaudeModel -cnotmatch '^claude-[a-z0-9][a-z0-9_.:-]{0,110}$') {
        throw 'INVALID_MODEL_SLUG'
    }
    if ($Proxy) {
        if ($Proxy -cnotmatch '^http://127\.0\.0\.1:([1-9]\d{0,4})$' -or [int]$Matches[1] -gt 65535) {
            throw 'LOOPBACK_HTTP_PROXY_REQUIRED'
        }
    }
    $login = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        if ([Security.Principal.WindowsPrincipal]::new($login).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'ORDINARY_WINDOWS_USER_REQUIRED'
        }
        $sid = $login.User.Value
    } finally { $login.Dispose() }
    $homeDir = (Get-PhysicalItem ([Environment]::GetFolderPath('UserProfile')) -Directory).FullName
    $runtimeFile = (Get-PhysicalItem $RuntimeConfig).FullName
    $runtime = (Read-LocalJson (Get-PhysicalItem $runtimeFile)).value
    if (!$runtime.central_codex -or ($runtime.port -isnot [int] -and $runtime.port -isnot [long]) -or
        $runtime.port -lt 1024 -or $runtime.port -gt 65535) {
        throw 'PORTABLE_CENTRAL_RUNTIME_REQUIRED'
    }
    $port = [int]$runtime.port
    $recovery = (Get-PhysicalItem ([string]$runtime.recovery_dir) -Directory).FullName
    if ($recovery -ine (Join-Path $homeDir ".ai-rule-dsh\$port\recovery")) { throw 'PORTABLE_CENTRAL_RUNTIME_REQUIRED' }
    Assert-PrivateRecovery $recovery $sid -Root
    Assert-Stopped $port $runtimeFile
    $poolFile = Get-PhysicalItem ([string]$runtime.pool_config)
    $pool = Read-LocalJson $poolFile
    if ((Get-PhysicalItem ([string]$pool.value.runtime_config)).FullName -ine $runtimeFile) {
        throw 'RUNTIME_POOL_PAIR_REQUIRED'
    }
    $workspace = Get-PhysicalItem ([string]$pool.value.workspace_root) -Directory
    $profileHash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $repo 'bridges\provider\antigravity\ai-rule-worker-text.md')).Hash
    $profiles = @('.agents\agents\ai-rule-worker-text\agent.md', '.agents\agents\ai-rule-worker-text.md') |
        ForEach-Object { Join-Path $workspace.FullName $_ } | Where-Object { Test-Path -LiteralPath $_ }
    if (@($profiles).Count -eq 0) { throw 'INSTALL_TEXT_WORKER_PROFILE_FIRST' }
    foreach ($profile in $profiles) {
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Get-PhysicalItem $profile).FullName).Hash -cne $profileHash) { throw 'TEXT_WORKER_PROFILE_UNVERIFIED' }
    }
    $agy = Get-PhysicalItem (Join-Path $homeDir 'AppData\Local\agy\bin\agy.exe')
    $signature = Get-AuthenticodeSignature -LiteralPath $agy.FullName
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -cne 'Google LLC') {
        throw 'GOOGLE_PROGRAM_SIGNATURE_UNVERIFIED'
    }
    $providers = Get-OptionalProperty $pool.value 'providers'
    if ($null -eq $providers) {
        $providers = [pscustomobject]@{}
        $pool.value | Add-Member -NotePropertyName 'providers' -NotePropertyValue $providers -Force
    }
    if ($providers -isnot [pscustomobject]) { throw 'INVALID_LOCAL_CONFIGURATION' }
    $gemini = Get-OptionalProperty $providers 'gemini'
    $claude = Get-OptionalProperty $providers 'antigravity-claude'
    $newRoutes = $null -eq $gemini -and $null -eq $claude
    if (!$newRoutes) {
        Assert-CompatibleProvider $gemini $GeminiModel $agy.FullName $Proxy
        Assert-CompatibleProvider $claude $ClaudeModel $agy.FullName $Proxy
    }
    $programDir = Join-Path $recovery 'agy-verified-1.5.25'
    $programMarker = Join-Path $programDir 'verified-program.opt-in'
    $accountMarker = Join-Path $recovery 'agy-windows-login-evidence.opt-in'
    $promotionMarker = Join-Path $recovery 'agy-program-promotion.opt-in'
    if (Test-Path -LiteralPath $programDir) { Assert-PrivateRecovery $programDir $sid }
    $null = Test-OptIn $programMarker 'AI_RULE_DSH_VERIFIED_AGY_1_5_25'
    $null = Test-OptIn $accountMarker 'AI_RULE_DSH_AGY_WINDOWS_LOGIN_EVIDENCE_1'
    $null = Test-OptIn $promotionMarker 'AI_RULE_DSH_AGY_PROGRAM_PROMOTION_1'
    if ($Apply) {
        Assert-Stopped $port $runtimeFile
        [void][IO.Directory]::CreateDirectory($programDir)
        Assert-PrivateRecovery $programDir $sid
        Write-OptIn $programMarker 'AI_RULE_DSH_VERIFIED_AGY_1_5_25'
        Write-OptIn $accountMarker 'AI_RULE_DSH_AGY_WINDOWS_LOGIN_EVIDENCE_1'
        if ($newRoutes) {
            foreach ($route in @(@('gemini', $GeminiModel), @('antigravity-claude', $ClaudeModel))) {
                $settings = @{ enabled = $true; executable = $agy.FullName; model = $route[1]; models = @($route[1]);
                    version = '1.5.25'; nativeTools = $true; strictTextOnly = $true; requireUsageConsent = $true;
                    capabilities = @{ readOnly = $false; workspaceWrite = $false; commands = $false } }
                if ($Proxy) { $settings.proxy = $Proxy }
                $providers | Add-Member -NotePropertyName $route[0] -NotePropertyValue $settings
            }
            Set-PoolConfiguration $poolFile $pool.bytes $pool.value
        }
        elseif ($EnableNativeTools) {
            foreach ($provider in @($gemini,$claude)) {
                $provider | Add-Member -NotePropertyName nativeTools -NotePropertyValue $true -Force
            }
            Set-PoolConfiguration $poolFile $pool.bytes $pool.value
        }
        Write-OptIn $promotionMarker 'AI_RULE_DSH_AGY_PROGRAM_PROMOTION_1'
    }
    [pscustomobject]@{ status = if ($Apply) { 'enabled' } else { 'plan' }; qualification = 'after-runtime-start';
        google_signed_program = $true; existing_routes_preserved = !$newRoutes; port = $port } | ConvertTo-Json -Compress
}
catch {
    $code = $_.Exception.Message
    if ($code -cnotmatch '^[A-Z][A-Z_]{5,65}$') { $code = 'ANTIGRAVITY_SETUP_FAILED' }
    [Console]::Error.WriteLine($code)
    exit 1
}
