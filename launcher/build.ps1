param([switch]$IconsOnly)

$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:WINDIR 'Microsoft.NET'
$csc = Join-Path $framework 'Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc -PathType Leaf)) {
    $csc = Join-Path $framework 'Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path -LiteralPath $csc -PathType Leaf)) {
    throw 'Install Microsoft .NET Framework 4.x to build InkDesk.'
}

$common = @('/nologo', '/utf8output', '/codepage:65001', '/optimize+', '/platform:anycpu',
    '/reference:System.dll', '/reference:System.Drawing.dll')
$iconCompiler = Join-Path $PSScriptRoot ('IconBuild-' + [guid]::NewGuid().ToString('N') + '.exe')
try {
    & $csc @common /target:exe "/out:$iconCompiler" (Join-Path $PSScriptRoot 'IconBuild.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Icon generator compilation failed.' }
    & $iconCompiler $PSScriptRoot
    if ($LASTEXITCODE -ne 0) { throw 'Icon generation failed.' }
} finally {
    if (Test-Path -LiteralPath $iconCompiler -PathType Leaf) {
        Remove-Item -LiteralPath $iconCompiler
    }
}
if ($IconsOnly) { return }

# Keep the build script ASCII-safe for Windows PowerShell 5.1.
$filename = [string][char]0x62fe + [char]0x58a8 + '.exe'
$exe = Join-Path (Split-Path -Parent $PSScriptRoot) $filename
$icon = Join-Path $PSScriptRoot 'inkdesk.ico'
& $csc @common /target:winexe /reference:System.Windows.Forms.dll "/win32icon:$icon" "/out:$exe" (Join-Path $PSScriptRoot 'Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }
Get-Item -LiteralPath $exe | Select-Object FullName, Length
