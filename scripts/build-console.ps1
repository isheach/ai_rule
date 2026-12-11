#Requires -Version 5.1
param([string]$WebViewPackage, [string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$output = if($OutputDirectory){ [IO.Path]::GetFullPath($OutputDirectory) }else{ Join-Path $repo 'dist' }
$compiler = Join-Path ([Environment]::GetFolderPath('Windows')) 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'Windows .NET Framework 4.8 is required.' }
$version = '1.0.3537.50'
$sha256 = '5EA526BBD728ADDA0DA4D31219267E96460494A427E4894C4E09D9F320F4B9AA'
$cache = Join-Path ([IO.Path]::GetTempPath()) ('AiRule-webview-build-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($cache)
try {
    if (!$WebViewPackage) {
        $WebViewPackage = Join-Path $cache 'webview.nupkg'
        Invoke-WebRequest -UseBasicParsing -Uri ("https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg") -OutFile $WebViewPackage
    }
    if ((Get-FileHash -LiteralPath $WebViewPackage -Algorithm SHA256).Hash -ne $sha256) { throw 'WebView2 SDK package hash mismatch.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($WebViewPackage))
    $core = 'Microsoft.Web.WebView2.Core.dll'; $forms = 'Microsoft.Web.WebView2.WinForms.dll'
    $assets = [ordered]@{}
    $assets[$core] = "lib/net462/$core"; $assets[$forms] = "lib/net462/$forms"
    $assets['WebView2-LICENSE.txt'] = 'LICENSE.txt'
    foreach ($arch in 'x86','x64','arm64') { $assets["loader.$arch"] = "runtimes/win-$arch/native/WebView2Loader.dll" }
    try {
        foreach ($key in $assets.Keys) {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($assets[$key]), (Join-Path $cache $key))
        }
    } finally { $zip.Dispose() }
    [void][IO.Directory]::CreateDirectory($output)
    $exe = Join-Path $output 'DSH Console.exe'
    $tempExe = Join-Path $cache 'DSH Console.exe'
    $options = @('/nologo','/target:winexe','/platform:anycpu','/optimize+','/warnaserror+','/codepage:65001',
        '/r:System.Windows.Forms.dll','/r:System.Core.dll','/r:System.Drawing.dll','/r:System.Web.Extensions.dll',
        ('/r:'+(Join-Path $cache $core)),('/r:'+(Join-Path $cache $forms)),("/out:$tempExe"))
    foreach ($name in $assets.Keys) { $options += '/resource:'+(Join-Path $cache $name)+','+$name }
    foreach ($name in 'index.html','styles.css','connection.js','app.js') {
        $options += '/resource:'+(Join-Path $repo ('bridges\runtime\ui\'+$name))+',ui.'+$name
    }
    foreach ($file in 'ConsoleLauncher.cs','PanelEndpoint.cs','TrayWindow.cs','WebViewDependencies.cs') {
        $options += Join-Path $repo ('bridges\runtime\windows\'+$file)
    }
    & $compiler @options
    if ($LASTEXITCODE) { throw 'The Windows tray console did not build.' }
    & (Join-Path $PSScriptRoot 'verify-console-assets.ps1') -ConsoleExecutable $tempExe
    [IO.File]::Copy($tempExe,$exe,$true)
    Write-Output $exe
} finally {
    $base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
    $owned = [IO.Path]::GetFullPath($cache)
    if ([IO.Path]::GetDirectoryName($owned) -eq $base -and [IO.Path]::GetFileName($owned) -match '^AiRule-webview-build-[0-9a-f]{32}$' -and
        (Test-Path -LiteralPath $owned -PathType Container) -and -not ((Get-Item -LiteralPath $owned).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $owned -Recurse -Force
    }
}
