# A connected tunnel wins. A stale child or a saved proxy alone does not.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$state=[ordered]@{tunnelReady=$false;proxyEnabled=$false;localPort=0;ownedByV2rayN=$false}
$internet=Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
if ($internet.ProxyEnable -eq 1 -and $internet.ProxyServer -match '(?i)(?:^|;)\s*(?:https=)?(?:http://)?127\.0\.0\.1:([1-9][0-9]{0,4})(?:;|$)') {
    $state.proxyEnabled=$true
    $state.localPort=[int]$Matches[1]
}
$apps=@(Get-CimInstance Win32_Process -Filter "Name='KuaiLian.exe' OR Name='xxnetwork.exe' OR Name='v2rayN.exe' OR Name='sing-box.exe' OR Name='xray.exe' OR Name='mihomo.exe'")
$parents=@($apps | Where-Object Name -eq 'KuaiLian.exe' | Select-Object -ExpandProperty ProcessId)
$active=@($apps | Where-Object { $_.Name -eq 'xxnetwork.exe' -and $_.ParentProcessId -in $parents })
if ($active.Count) {
    $routes=Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
        Where-Object { $_.InterfaceAlias -match '^utun[0-9]+$' -and $_.State -ne 'Dead' }
    if ($routes) {
        $state.tunnelReady=$true
        # With two exits, test only the preferred tunnel before choosing.
        # Never send an image, access token or model prompt to the probe.
        if ($state.proxyEnabled) {
            $curl=Join-Path $env:SystemRoot 'System32\curl.exe'
            $reply=& $curl -q --noproxy '*' --silent --max-time 3 --output NUL --write-out '%{http_code}' 'https://cloudcode-pa.googleapis.com/'
            $state.tunnelReady=$LASTEXITCODE -eq 0 -and $reply -match '^[234][0-9]{2}$'
        }
    }
}
if (!$state.tunnelReady -and $state.proxyEnabled -and $state.localPort -le 65535) {
    $ports=@(Get-NetTCPConnection -State Listen -LocalPort $state.localPort -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in '127.0.0.1','0.0.0.0','::' } | Select-Object -ExpandProperty OwningProcess)
    $clients=@($apps | Where-Object Name -eq 'v2rayN.exe' | Select-Object -ExpandProperty ProcessId)
    $match=@($apps | Where-Object { $_.ProcessId -in $ports -and ($_.ProcessId -in $clients -or
        ($_.ParentProcessId -in $clients -and $_.Name -in 'sing-box.exe','xray.exe','mihomo.exe')) })
    $state.ownedByV2rayN=($match.Count -gt 0)
}
$state | ConvertTo-Json -Compress
