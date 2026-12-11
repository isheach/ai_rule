#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$ConsoleExecutable,
    [string]$AssetDirectory
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (!$ConsoleExecutable) { $ConsoleExecutable = Join-Path $repo 'dist\DSH Console.exe' }
if (!$AssetDirectory) { $AssetDirectory = Join-Path $repo 'bridges\runtime\ui' }

$executable = (Get-Item -LiteralPath $ConsoleExecutable).FullName
$assets = (Get-Item -LiteralPath $AssetDirectory).FullName
if (!(Test-Path -LiteralPath $executable -PathType Leaf) -or !(Test-Path -LiteralPath $assets -PathType Container)) {
    throw 'Provide the built DSH Console executable and its source UI directory.'
}
$arguments = @('--probe', '--verify-ui-assets', ('"' + $assets.TrimEnd('\') + '"'))
$probe = Start-Process -FilePath $executable -ArgumentList $arguments -WindowStyle Hidden -PassThru
try {
    if (!$probe.WaitForExit(10000) -or $probe.ExitCode -ne 0) {
        throw 'The Windows tray executable does not match the source UI. Rebuild it with build-windows-framework.ps1.'
    }
} finally { $probe.Dispose() }
