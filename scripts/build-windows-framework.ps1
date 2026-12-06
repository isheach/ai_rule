#Requires -Version 5.1
param([string]$WebViewPackage)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
& (Join-Path $PSScriptRoot 'build-console.ps1') -WebViewPackage $WebViewPackage
& (Join-Path $PSScriptRoot 'build-antigravity-quota.ps1')
& (Join-Path $PSScriptRoot 'build-runtime-task-host.ps1')
Join-Path $repo 'dist\DshRuntimeTaskHost.exe'
