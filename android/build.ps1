# Build from Windows PowerShell 5.1+ or pwsh. The bundled tools stay private.
# With a clean checkout use -JdkHome <JDK17> -SdkRoot <Android SDK 35> or
# set JAVA_HOME and ANDROID_SDK_ROOT. No installed Gradle or network is used.
[CmdletBinding()]
param(
    [string]$JdkHome,
    [string]$SdkRoot
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-InkDeskTool {
    param([string]$Executable, [string[]]$ToolArgs)
    & $Executable @ToolArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Build failed at $([IO.Path]::GetFileName($Executable)) (exit $LASTEXITCODE)"
    }
}

$cache = Join-Path $PSScriptRoot '.buildtools'
if (!$JdkHome) {
    $JdkHome = Join-Path $cache 'jdk'
    if (!(Test-Path -LiteralPath "$JdkHome\bin\javac.exe")) { $JdkHome = $env:JAVA_HOME }
}
if (!$SdkRoot) {
    $SdkRoot = Join-Path $cache 'sdk'
    if (!(Test-Path -LiteralPath "$SdkRoot\platforms\android-35\android.jar")) {
        $SdkRoot = $env:ANDROID_SDK_ROOT
        if (!$SdkRoot) { $SdkRoot = $env:ANDROID_HOME }
    }
}
if (!$JdkHome -or !$SdkRoot) { throw 'Provide -JdkHome <JDK 17> and -SdkRoot <Android SDK 35>.' }
$jdk = (Resolve-Path -LiteralPath $JdkHome).Path
$sdk = (Resolve-Path -LiteralPath $SdkRoot).Path
$bt = Get-ChildItem -LiteralPath "$sdk\build-tools" -Directory |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' -and [version]$_.Name -ge [version]'35.0.0' } |
    Sort-Object -Property { [version]$_.Name } -Descending | Select-Object -First 1
if (!$bt) { throw 'Android build-tools 35.0.1 or newer required.' }
$tools = $bt.FullName
$platform = "$sdk\platforms\android-35\android.jar"
$java = "$jdk\bin\java.exe"
$signer = "$tools\lib\apksigner.jar"
foreach ($file in @($java,"$jdk\bin\javac.exe","$jdk\bin\keytool.exe",
        "$tools\aapt2.exe","$tools\zipalign.exe","$tools\core-lambda-stubs.jar",
        "$tools\lib\d8.jar",$signer,$platform,"$PSScriptRoot\AndroidManifest.xml","$PSScriptRoot\..\web\index.html")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing file: $file" }
}

# Work relative to the project, including when its path contains non-ASCII text.
$session = [guid]::NewGuid().ToString('N')
$stage = ".buildtools\apk-$session"
$stagePath = Join-Path $PSScriptRoot $stage
$apk = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\InkDesk.apk'))
Push-Location -LiteralPath $PSScriptRoot
try {
    New-Item -ItemType Directory -Path "$stage\classes", "$stage\dex" -Force | Out-Null
    $sources = @(Get-ChildItem -LiteralPath '.\src' -Filter '*.java' -File -Recurse |
        ForEach-Object { $_.FullName.Substring($PSScriptRoot.Length + 1) })
    if (!$sources.Count) { throw 'No Java files under android/src.' }

    Write-Host '[1/5] Compiling Android resources and packaging web assets'
    $platformForAapt = Resolve-Path -LiteralPath $platform -Relative
    $link = @('link', '-I', $platformForAapt, '--manifest', 'AndroidManifest.xml',
        '--min-sdk-version', '26', '--target-sdk-version', '35', '-A', '..\web', '-o', "$stage\base.apk")
    if ((Test-Path -LiteralPath 'res') -and (Get-ChildItem -LiteralPath 'res' -File -Recurse)) {
        Invoke-InkDeskTool "$tools\aapt2.exe" @('compile', '--dir', 'res', '-o', "$stage\res.zip")
        $link += "$stage\res.zip"
    }
    Invoke-InkDeskTool "$tools\aapt2.exe" $link

    Write-Host '[2/5] Compiling Java 8 sources'
    $compile = @('-J-Dfile.encoding=UTF-8', '-source', '8', '-target', '8', '-encoding', 'UTF-8',
        '-bootclasspath', "$platform;$tools\core-lambda-stubs.jar", '-d', "$stage\classes") + $sources
    Invoke-InkDeskTool "$jdk\bin\javac.exe" $compile
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory("$stagePath\classes", "$stagePath\classes.jar")

    Write-Host '[3/5] Converting to DEX and aligning APK'
    Invoke-InkDeskTool $java @('-Xmx1g', '-cp', "$tools\lib\d8.jar", 'com.android.tools.r8.D8',
        '--release', '--lib', $platform, '--min-api', '26', '--output', "$stage\dex", "$stage\classes.jar")
    $zip = [IO.Compression.ZipFile]::Open("$stagePath\base.apk", [IO.Compression.ZipArchiveMode]::Update)
    try {
        if (!$zip.GetEntry('assets/index.html')) { throw 'Missing assets/index.html in APK.' }
        foreach ($dex in Get-ChildItem -LiteralPath "$stage\dex" -File -Filter 'classes*.dex') {
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $dex.FullName, $dex.Name,
                [IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
        if (!$zip.GetEntry('classes.dex')) { throw 'No classes.dex produced.' }
    } finally { $zip.Dispose() }
    Invoke-InkDeskTool "$tools\zipalign.exe" @('-f', '4', "$stage\base.apk", "$stage\aligned.apk")

    Write-Host '[4/5] Signing with the local private key'
    $store = '.private\inkdesk.p12'
    $passwordFile = '.private\password.txt'
    if ((Test-Path -LiteralPath $store) -ne (Test-Path -LiteralPath $passwordFile)) {
        throw 'Incomplete signing key. Restore both inkdesk.p12 and password.txt in android/.private before building.'
    }
    if (!(Test-Path -LiteralPath $store)) {
        New-Item -ItemType Directory -Path '.private' -Force | Out-Null
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        $bytes = New-Object byte[] 32
        try { $random.GetBytes($bytes) } finally { $random.Dispose() }
        $newPass = "$stage\password.txt"
        $newKey = "$stage\inkdesk.p12"
        [IO.File]::WriteAllText("$stagePath\password.txt", [Convert]::ToBase64String($bytes), [Text.Encoding]::ASCII)
        Invoke-InkDeskTool "$jdk\bin\keytool.exe" @('-J-Duser.language=en', '-genkeypair', '-noprompt', '-storetype', 'PKCS12',
            '-keystore', $newKey, '-storepass:file', $newPass, '-keypass:file', $newPass, '-alias', 'inkdesk',
            '-keyalg', 'RSA', '-keysize', '3072', '-validity', '10000', '-dname', 'CN=InkDesk Personal')
        [IO.File]::Copy("$stagePath\inkdesk.p12", "$PSScriptRoot\$store")
        [IO.File]::Copy("$stagePath\password.txt", "$PSScriptRoot\$passwordFile")
        Write-Host 'Keep a private backup of android/.private for future app updates. Do not distribute it.'
    }
    Invoke-InkDeskTool $java @('-jar', $signer, 'sign', '--ks', $store, '--ks-key-alias', 'inkdesk',
        '--ks-pass', "file:$passwordFile", '--v4-signing-enabled', 'false',
        '--out', "$stage\signed.apk", "$stage\aligned.apk")

    Write-Host '[5/5] Checking APK signature and alignment'
    Invoke-InkDeskTool $java @('-jar', $signer, 'verify', '--verbose', '--print-certs', "$stage\signed.apk")
    Invoke-InkDeskTool "$tools\zipalign.exe" @('-c', '4', "$stage\signed.apk")
    [IO.File]::Copy("$stagePath\signed.apk", $apk, $true)
    Write-Host "Built $apk"
} finally {
    Pop-Location
    # Only clear this run's exact staging folder, never the SDK or signing key.
    $verified = [IO.Path]::GetFullPath($stagePath)
    if (([IO.Path]::GetDirectoryName($verified) -eq $cache) -and
        ([IO.Path]::GetFileName($verified) -eq "apk-$session") -and
        (Test-Path -LiteralPath $verified -PathType Container)) {
        Remove-Item -LiteralPath $verified -Recurse -Force
    }
}
