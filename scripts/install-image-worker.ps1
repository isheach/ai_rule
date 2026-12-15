#Requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory)][string]$AgyExecutable, [switch]$StageOnly)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:USERPROFILE '.ai-rule-framework-recovery\vision-login-47831'
$source = Join-Path (Split-Path $PSScriptRoot -Parent) 'bridges\provider\windows'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$utf8 = [Text.UTF8Encoding]::new($false)
function Confirm-OrdinaryDirectory([string]$Path) {
    if (!(Test-Path -LiteralPath $Path)) { [void][IO.Directory]::CreateDirectory($Path) }
    $item = Get-Item -LiteralPath $Path -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected directory link' }
}
function Confirm-OfficialAgy([string]$Path) {
    $sig = Get-AuthenticodeSignature -LiteralPath $Path
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Google LLC(?:,|$)') { throw 'Invalid Google executable signature' }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}
function Set-VisionAccess([string]$Path, [string]$Grant) {
    $rights = @('/inheritance:r','/grant:r',("*"+$userSid+':(OI)(CI)F'),'*S-1-5-18:(OI)(CI)F','*S-1-5-32-544:(OI)(CI)F')
    if ($Grant) { $rights += $Grant }
    & icacls.exe $Path @rights | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Image directory ACL failed' }
}
Confirm-OrdinaryDirectory (Split-Path $root -Parent)
Confirm-OrdinaryDirectory $root
Set-VisionAccess $root
if (Test-Path -LiteralPath (Join-Path $root 'vision-job-v1')) { throw 'Close or recover the original image job first.' }
foreach ($part in @('data','data\.gemini','data\.gemini\antigravity-cli','client','build')) {
    Confirm-OrdinaryDirectory (Join-Path $root $part)
}
$client = Join-Path $root 'client\agy.exe'
$sha = Confirm-OfficialAgy $AgyExecutable
if (!(Test-Path -LiteralPath $client)) { Copy-Item -LiteralPath $AgyExecutable -Destination $client }
if ($sha -ne (Confirm-OfficialAgy $client)) { throw 'Different isolated AGY release. Preserve this client until a verified upgrade.' }
$build = Join-Path $root 'build'
$pin = Join-Path $build 'VisionPin.cs'
[IO.File]::WriteAllText($pin,('internal static partial class VisionWorker { private const string NativeHash = "'+$sha+'"; }'),$utf8)
$worker = Join-Path $build 'VisionWorker.exe'
$reader = Join-Path $build 'DSH.ImageAttachmentReader.exe'
& $compiler /nologo /target:exe /platform:x64 /codepage:65001 /optimize+ /define:DSH_VISION_INSTALLED "/out:$worker" $pin (Join-Path $source 'VisionWorker.cs')
if ($LASTEXITCODE -ne 0) { throw 'VisionWorker build failed' }
& $compiler /nologo /target:exe /platform:x64 /codepage:65001 /optimize+ /reference:System.Drawing.dll "/out:$reader" (Join-Path $source 'ImageAttachmentReader.cs')
if ($LASTEXITCODE -ne 0) { throw 'Reader build failed' }
$sid = & $worker provision
if ($LASTEXITCODE -ne 0 -or $sid -notmatch '^S-1-15-2-(\d+-){6}\d+$') { throw 'Image AppContainer failed' }
Set-VisionAccess (Join-Path $root 'client') ("*"+$sid+':(OI)(CI)RX')
Set-VisionAccess (Join-Path $root 'data') ("*"+$sid+':(OI)(CI)M')
$manifest = @{reader=(Get-FileHash -LiteralPath $reader).Hash.ToLowerInvariant(); worker=(Get-FileHash -LiteralPath $worker).Hash.ToLowerInvariant(); client=$sha.ToLowerInvariant()}
$pinPath=Join-Path $build 'vision-binaries.json'
[IO.File]::WriteAllText($pinPath,($manifest|ConvertTo-Json -Compress),$utf8)
if (!$StageOnly) {
    foreach ($file in @($worker,$reader,$pinPath)) { Copy-Item -LiteralPath $file -Destination $source -Force }
}
[pscustomobject]@{staged=$true; installed=!$StageOnly; profile=$sid; cli=(& $client --version)}
