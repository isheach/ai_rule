#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$fixture = Join-Path $PSScriptRoot 'runtime-task-host.windows.ps1'
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    & $fixture
    return
}
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Run the fixture as an ordinary Windows user; the temporary task bootstrap is for GitHub-hosted Windows runners.'
}
$base=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$name='AiRuleDshCI-' + [guid]::NewGuid().ToString('N')
$scratch=Join-Path $base $name
$runner=Join-Path $scratch 'run-fixture.mjs'
$manifest=Join-Path $scratch 'fixture.json'
$report=Join-Path $scratch 'result.json'
$encoding=[Text.UTF8Encoding]::new($false)
$runtimeHost=Join-Path (Split-Path -Parent $PSScriptRoot) 'dist\DshRuntimeTaskHost.exe'
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$psExe=Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$registered=$false
New-Item -Path $scratch -ItemType Directory | Out-Null
try {
    [IO.File]::WriteAllText($manifest, (@{shell=$psExe; fixture=$fixture; report=$report}|ConvertTo-Json), $encoding)
    [IO.File]::WriteAllText($runner,@'
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const config = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const result = spawnSync(config.shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', config.fixture],
  { windowsHide: true, encoding: 'utf8', timeout: 85000 });
fs.writeFileSync(config.report + '.pending', JSON.stringify({ exit: result.status, stdout: result.stdout, stderr: result.stderr,
  error: result.error?.code ?? null }));
fs.renameSync(config.report + '.pending', config.report);
process.exitCode = result.status ?? 1;
'@,$encoding)
    $action=New-ScheduledTaskAction -Execute $runtimeHost -Argument ('"{0}" "{1}" "{2}"' -f $node,$runner,$manifest) -WorkingDirectory $PSScriptRoot
    $limited=New-ScheduledTaskPrincipal -UserId $identity.User.Value -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromMinutes(2)) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $name -Action $action -Principal $limited -Settings $settings | Out-Null
    $registered=$true
    Start-ScheduledTask -TaskName $name
    $deadline=[DateTime]::UtcNow.AddSeconds(95)
    while (!(Test-Path -LiteralPath $report) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 200 }
    if (!(Test-Path -LiteralPath $report)) { throw ('Limited CI bootstrap did not run. Task result: ' + (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult) }
    $result=Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
    if ($result.exit -ne 0) { throw ('Ordinary-account Windows fixture failed: ' + $result.error + ' ' + $result.stderr) }
    Write-Output $result.stdout
} finally {
    if ($registered) {
        Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
    $dir=Get-Item -LiteralPath $scratch -Force
    if ($dir.FullName -cne [IO.Path]::Combine($base,$name) -or $dir.Name -notmatch '^AiRuleDshCI-[a-f0-9]{32}$' -or $dir.LinkType) {
        throw 'Temporary CI files could not be verified for removal.'
    }
    Remove-Item -LiteralPath $dir.FullName -Recurse
}
