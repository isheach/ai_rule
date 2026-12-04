#Requires -Version 5.1
[CmdletBinding()]
param([string]$OutputPath)

$ErrorActionPreference = 'Stop'
$repository = Split-Path -Parent $PSScriptRoot
if (-not $OutputPath) { $OutputPath = Join-Path $repository 'dist\AntigravityQuotaPty.exe' }
$source = Join-Path $repository 'bridges\runtime\windows\AntigravityQuotaPty.cs'
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$target = [IO.Path]::GetFullPath($OutputPath)
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The 64-bit Windows .NET Framework C# compiler is unavailable.' }
$null = [IO.Directory]::CreateDirectory((Split-Path -Parent $target))
& $compiler /nologo /target:exe /platform:x64 /optimize+ /r:System.Web.Extensions.dll "/out:$target" $source
if ($LASTEXITCODE -ne 0) { throw 'The Antigravity quota helper could not be built.' }
Write-Output $target
