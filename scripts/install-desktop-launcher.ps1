#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$RuntimeConfig,
    [string]$ShortcutPath = (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'DSH 启动器.lnk')
)

$ErrorActionPreference = 'Stop'
if (![IO.Path]::IsPathRooted($ShortcutPath) -or [IO.Path]::GetExtension($ShortcutPath) -ine '.lnk') {
    throw 'Choose an absolute .lnk path on this Windows user profile.'
}
$config = (Get-Item -LiteralPath $RuntimeConfig -ErrorAction Stop).FullName
if (![IO.File]::Exists($config)) { throw 'The runtime configuration does not exist.' }
$repo = Split-Path -Parent $PSScriptRoot
$executable = Join-Path $repo 'dist\DSH Console.exe'
if (!(Test-Path -LiteralPath $executable -PathType Leaf)) { throw 'Run build-windows-framework.ps1 before creating this shortcut.' }
& (Join-Path $PSScriptRoot 'verify-console-assets.ps1') -ConsoleExecutable $executable
$directory = Split-Path -Parent $executable
$lnk = [IO.Path]::GetFullPath($ShortcutPath)
if (!(Test-Path -LiteralPath (Split-Path -Parent $lnk) -PathType Container)) { throw 'The shortcut directory does not exist.' }
$arguments = '--start-runtime --config "{0}"' -f $config
$oldArguments = '--config "{0}"' -f $config
$sh = New-Object -ComObject WScript.Shell
$prior = $null
$priorHash = $null
if (Test-Path -LiteralPath $lnk) {
    $priorHash = (Get-FileHash -LiteralPath $lnk).Hash
    $prior = $sh.CreateShortcut($lnk)
    if ($prior.TargetPath -ine $executable -or $prior.Arguments -notin @($arguments,$oldArguments)) {
        throw 'An existing shortcut points to another application or runtime. Choose another shortcut path.'
    }
    if ($prior.Arguments -ceq $arguments -and $prior.WorkingDirectory -ieq $directory) { Write-Output $lnk; return }
}
$stage = Join-Path (Split-Path -Parent $lnk) ('.dsh-launcher-' + [guid]::NewGuid().ToString('N') + '.lnk')
try {
    $shortcut = $sh.CreateShortcut($stage)
    $shortcut.TargetPath = $executable
    $shortcut.Arguments = $arguments
    $shortcut.WorkingDirectory = $directory
    $shortcut.IconLocation = if ($prior) { $prior.IconLocation } else { $executable + ',0' }
    $shortcut.Description = if ($prior) { $prior.Description } else { 'DSH 运行控制台' }
    $shortcut.Save()
    if ($prior) {
        if ((Get-FileHash -LiteralPath $lnk).Hash -cne $priorHash) { throw 'The existing shortcut changed during setup.' }
        [IO.File]::Replace($stage, $lnk, [NullString]::Value)
    } else {
        [IO.File]::Move($stage, $lnk)
    }
    Write-Output $lnk
}
finally { if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage } }
