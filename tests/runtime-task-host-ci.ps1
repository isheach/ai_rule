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
    throw 'The separate Windows fixture user is only created on a disposable GitHub-hosted runner.'
}
$base=[IO.Path]::GetFullPath([Environment]::GetFolderPath('CommonDocuments')).TrimEnd('\')
$name='AiRuleDshCI-' + [guid]::NewGuid().ToString('N')
$scratch=Join-Path $base $name
$checkout=Join-Path $scratch 'reviewed source'
$archive=Join-Path $scratch 'source.zip'
$temp=Join-Path $scratch 'temp'
$repo=Split-Path -Parent $PSScriptRoot
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$psExe=Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$account=$null
New-Item -Path $scratch,$temp -ItemType Directory | Out-Null
try {
    $password=[Security.SecureString]::new()
    foreach ($ch in ('aB1!'+[guid]::NewGuid().ToString('N')).ToCharArray()) { $password.AppendChar($ch) }
    $password.MakeReadOnly()
    $account=New-LocalUser -Name ('DshCI_' + [guid]::NewGuid().ToString('N').Substring(0,8)) -Password $password -PasswordNeverExpires
    $users=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    if (!(Get-LocalGroupMember -SID $users | Where-Object SID -eq $account.SID)) { Add-LocalGroupMember -SID $users -Member $account }
    $acl=Get-Acl -LiteralPath $scratch
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($account.SID,'Modify','ContainerInherit,ObjectInherit','None','Allow'))
    Set-Acl -LiteralPath $scratch -AclObject $acl

    & git -C $repo archive --format=zip "--output=$archive" HEAD
    if ($LASTEXITCODE) { throw 'Could not create the clean CI source export.' }
    Expand-Archive -LiteralPath $archive -DestinationPath $checkout
    $dist=Join-Path $checkout 'dist'
    [void][IO.Directory]::CreateDirectory($dist)
    foreach ($file in 'DshRuntimeTaskHost.exe','DSH Console.exe','AntigravityQuotaPty.exe') {
        Copy-Item -LiteralPath (Join-Path $repo ('dist\'+$file)) -Destination $dist
    }
    $installFixture=Join-Path $checkout 'tests\runtime-task-host.windows.ps1'
    $info=[Diagnostics.ProcessStartInfo]::new($psExe, ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -NoInteractiveTaskLaunch' -f $installFixture))
    $info.Domain=[Environment]::MachineName
    $info.UserName=$account.Name
    $info.Password=$password
    $info.LoadUserProfile=$true
    $info.WorkingDirectory=$checkout
    $info.CreateNoWindow=$true
    $info.UseShellExecute=$false
    $info.RedirectStandardOutput=$true
    $info.RedirectStandardError=$true
    $info.EnvironmentVariables['PATH']=(Split-Path -Parent $node)+';'+[Environment]::GetEnvironmentVariable('Path','Machine')
    $info.EnvironmentVariables['TEMP']=$temp
    $info.EnvironmentVariables['TMP']=$temp
    $child=[Diagnostics.Process]::Start($info)
    try {
        $stdout=$child.StandardOutput.ReadToEndAsync()
        $stderr=$child.StandardError.ReadToEndAsync()
        if (!$child.WaitForExit(85000)) { $child.Kill(); throw 'The ordinary-account Windows fixture timed out.' }
        if ($child.ExitCode -ne 0) { throw ('Ordinary-account Windows fixture failed: ' + $stderr.GetAwaiter().GetResult()) }
        Write-Output $stdout.GetAwaiter().GetResult()
    } finally { $child.Dispose() }
} finally {
    if ($account) { Remove-LocalUser -SID $account.SID }
    $dir=Get-Item -LiteralPath $scratch -Force
    if ($dir.FullName -cne [IO.Path]::Combine($base,$name) -or $dir.Name -notmatch '^AiRuleDshCI-[a-f0-9]{32}$' -or $dir.LinkType) {
        throw 'Temporary CI files could not be verified for removal.'
    }
    Remove-Item -LiteralPath $dir.FullName -Recurse
}
