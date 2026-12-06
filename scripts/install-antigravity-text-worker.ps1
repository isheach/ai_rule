#Requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory)][string]$WorkerDirectory)

$ErrorActionPreference = 'Stop'
if (![IO.Path]::IsPathRooted($WorkerDirectory)) { throw 'Choose the absolute path of the approved text-worker directory.' }
$worker = Get-Item -LiteralPath $WorkerDirectory
if (!$worker.PSIsContainer) { throw 'The approved text-worker directory does not exist.' }
$repo = Split-Path -Parent $PSScriptRoot
$source = Join-Path $repo 'bridges\provider\antigravity\ai-rule-worker-text.md'
$expected = (Get-FileHash -LiteralPath $source).Hash
$agents = Join-Path $worker.FullName '.agents\agents'
$current = @(Join-Path $agents 'ai-rule-worker-text\agent.md'); $current += Join-Path $agents 'ai-rule-worker-text.md'
$existing = @($current | Where-Object { Test-Path -LiteralPath $_ })
foreach ($profile in $existing) {
    if ((Get-FileHash -LiteralPath $profile).Hash -cne $expected) { throw 'A different local text-worker profile already exists; it was preserved.' }
}
if ($existing.Count) { Write-Output $existing[0]; return }
$target = $current[0]
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $target))
[IO.File]::Copy($source, $target, $false)
Write-Output $target
