param([string]$Output = (Join-Path $PSScriptRoot '..\dist\DshRuntimeTaskHost.exe'))
$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$src = Join-Path $PSScriptRoot '..\bridges\runtime\windows\RuntimeTaskHost.cs'
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The 64-bit Windows .NET Framework C# compiler is required.' }
$outputFile = [IO.Path]::GetFullPath($Output)
[IO.Directory]::CreateDirectory((Split-Path -Parent $outputFile)) | Out-Null
& $compiler /nologo /target:winexe /platform:x64 /optimize+ ('/out:' + $outputFile) $src
if ($LASTEXITCODE -ne 0) { throw 'DSH runtime task host compilation failed.' }
