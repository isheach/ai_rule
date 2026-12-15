#Requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('plan','probe','install','restore')][string]$Mode='plan',
    [string]$Config=(Join-Path $HOME '.codex\config.toml'),
    [string]$InstallRoot=(Join-Path $HOME '.ai-rule-dsh\framework\stdio-gc'),
    [string]$Node=(Get-Command node.exe -ErrorAction Stop).Source,
    [string]$Python=(Get-Command python.exe -ErrorAction Stop).Source,
    [string]$RestoreBinary,
    [switch]$Offline
)

Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$base=Join-Path (Split-Path -Parent $PSScriptRoot) 'bridges\stdio-gc'
$manifest=Join-Path $base 'Cargo.toml'
$manager=Join-Path $base 'manage.py'
$Node=(Get-Item -LiteralPath $Node).FullName
$oldNode=$env:DSH_NODE_EXE
$oldTarget=$env:CARGO_TARGET_DIR
$oldTest=$env:DSH_STDIO_TEST_EXE
try {
    if ($Mode -eq 'restore') {
        if (!$RestoreBinary) {throw 'Specify the currently registered DSH stdio relay with -RestoreBinary.'}
        $binary=(Get-Item -LiteralPath $RestoreBinary).FullName
    } else {
        $env:DSH_NODE_EXE=$Node
        if (!$env:CARGO_TARGET_DIR) {$env:CARGO_TARGET_DIR=Join-Path $env:TEMP 'ai-rule-stdio-build'}
        $options=@('--manifest-path',$manifest,'--locked')
        if ($Offline) {$options+='--offline'}
        & cargo.exe test @options
        if ($LASTEXITCODE -ne 0) {throw 'DSH relay unit tests failed'}
        & cargo.exe build --release @options
        if ($LASTEXITCODE -ne 0) {throw 'DSH relay build failed'}
        $binary=Join-Path $env:CARGO_TARGET_DIR 'release\dsh-stdio.exe'
        $env:DSH_STDIO_TEST_EXE=$binary
        & $Python -B (Join-Path $base 'test_relay.py')
        if ($LASTEXITCODE -ne 0) {throw 'DSH relay integration tests failed'}
        if ($Mode -eq 'install') {
            $hash=(Get-FileHash -LiteralPath $binary).Hash.ToLowerInvariant()
            $directory=Join-Path $InstallRoot $hash
            $null=New-Item -ItemType Directory -Path $directory -Force
            $item=Get-Item -LiteralPath $directory
            while ($item) {
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected linked directory.' }
                $item=$item.Parent
            }
            $installed=Join-Path $directory 'dsh-stdio.exe'
            if (!(Test-Path -LiteralPath $installed)) {[IO.File]::Copy($binary,$installed,$false)}
            if ((Get-FileHash -LiteralPath $installed).Hash -ne $hash) {throw 'Installed binary failed verification'}
            $binary=$installed
            Write-Output "Executable $installed"
        }
    }
    & $Python -B $manager $Mode --node $Node --config $Config --binary $binary
    if ($LASTEXITCODE -ne 0) {throw 'DSH stdio registration did not complete'}
} finally {
    $env:DSH_NODE_EXE=$oldNode
    $env:CARGO_TARGET_DIR=$oldTarget
    $env:DSH_STDIO_TEST_EXE=$oldTest
}
