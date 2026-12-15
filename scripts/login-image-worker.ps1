#Requires -Version 5.1
$ErrorActionPreference='Stop'
$Host.UI.RawUI.WindowTitle='DSH 看图登录  |  Google Antigravity'
$base=Join-Path $env:USERPROFILE '.ai-rule-framework-recovery\vision-login-47831\build'
$worker=Join-Path $base 'VisionWorker.exe'
$manifest=Get-Content -LiteralPath (Join-Path $base 'vision-binaries.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ((Get-FileHash -LiteralPath $worker).Hash -ne $manifest.worker) {throw 'Image worker integrity check failed'}
$state=Join-Path $base 'login-status.txt'
function Set-SignInState([string]$Value){[IO.File]::WriteAllText($state,$Value)}
Set-SignInState 'starting'
Write-Host 'DSH 看图专用登录' -ForegroundColor Cyan
Write-Host '请在浏览器里完成 Google 授权。如果页面给出授权码，请粘贴到这个窗口并按回车。'
Write-Host '授权码只交给本机的 Google 官方程序，不要发到聊天中。'
Write-Host ''
$start=[Diagnostics.ProcessStartInfo]::new($worker,'login')
$start.WorkingDirectory=$base
$start.UseShellExecute=$false
$start.RedirectStandardOutput=$true
$start.RedirectStandardError=$true
$session=[Diagnostics.Process]::Start($start)
$streams=@($session.StandardOutput,$session.StandardError)
$buffers=@([char[]]::new(512),[char[]]::new(512))
$reads=@($streams[0].ReadAsync($buffers[0],0,512),$streams[1].ReadAsync($buffers[1],0,512))
$seen=''
$opened=$false
while(!$session.HasExited){
    for($i=0;$i -lt 2;$i++){
        if(!$reads[$i] -or !$reads[$i].IsCompleted){continue}
        $n=$reads[$i].Result
        if(!$n){$reads[$i]=$null;continue}
        $chunk=[string]::new($buffers[$i],0,$n)
        $reads[$i]=$streams[$i].ReadAsync($buffers[$i],0,512)
        $seen+=$chunk
        if(!$opened -and $seen -match '(https://accounts\.google\.com/[^\s\x1b]+)[\s\x1b]'){
            $url=[uri]$Matches[1]
            if($url.Host -eq 'accounts.google.com'){
                try {Start-Process -FilePath $url.AbsoluteUri; $opened=$true; Set-SignInState 'browser-open'} catch {}
            }
        }
        if(!$opened -and $chunk -notmatch 'VERIFIED_APPCONTAINER') {Write-Host -NoNewline $chunk}
        if($opened -and $seen -match '(code|paste)' -and $seen -notmatch 'DSH_SHOWN'){
            Write-Host '浏览器已打开。如果页面给出了授权码，请把它粘贴在下方后按回车。' -ForegroundColor Green
            $seen+=' DSH_SHOWN'
        }
    }
    Start-Sleep -Milliseconds 80
}
Set-SignInState ('exit-'+$session.ExitCode)
if ($session.ExitCode -eq 0) { Write-Host '登录完成。' -ForegroundColor Green; Start-Sleep -Seconds 3 }
else {Write-Host '本次登录没有完成。可以关闭此窗口。'; Start-Sleep -Seconds 10}
