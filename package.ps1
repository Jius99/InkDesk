$ErrorActionPreference='Stop'
$dest=Join-Path $PSScriptRoot 'outputs\拾墨-1.5'
$desk=Join-Path $dest 'Windows便携版'
$nodeFolder=Get-Command node.exe -All | ForEach-Object {Split-Path $_.Source -Parent} | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'LICENSE') } | Select-Object -First 1
if(!$nodeFolder){throw 'Node.js distribution with LICENSE required'}
foreach($part in @('web','runtime')){New-Item -ItemType Directory -Force -Path (Join-Path $desk $part) | Out-Null}
$entryFiles=@('拾墨.exe','server.js','updater.js','gh-sync.js','diff.js','merge.js','certificate.ps1','使用说明.txt','CHANGELOG.md','mcp.js','mcp-tools.js','mcp-records.js','mcp-studio.js','mcp-files.js','MCP.md')
foreach($name in $entryFiles){
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $desk
}
foreach($name in @('index.html','app.js','studio.js','app.css','icons.js','icon.png','THIRD-PARTY.txt')){
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "web\$name") -Destination (Join-Path $desk 'web')
}
foreach($name in @('node.exe','LICENSE')){
    Copy-Item -LiteralPath (Join-Path $nodeFolder $name) -Destination (Join-Path $desk 'runtime')
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot '使用说明.txt') -Destination $dest
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'InkDesk.apk') -Destination (Join-Path $dest '拾墨-安卓版.apk')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'MCP.md') -Destination $dest
if(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'preview\desktop.png')){
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'preview\desktop.png') -Destination (Join-Path $dest '电脑界面示例.png')
}
if(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'preview\w390.png')){
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'preview\w390.png') -Destination (Join-Path $dest '手机界面示例.png')
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip=Join-Path $dest '拾墨-Windows-x64.zip'
$files=@(Get-ChildItem -LiteralPath $desk -Recurse -File)
if($files.Count -ne ($entryFiles.Count+9)){throw 'Please check portable package for unexpected files'}
$tmp=Join-Path $dest ([Guid]::NewGuid().ToString('N')+'.zip')
[IO.Compression.ZipFile]::CreateFromDirectory($desk,$tmp,[IO.Compression.CompressionLevel]::Optimal,$true,[Text.Encoding]::UTF8)
Move-Item -LiteralPath $tmp -Destination $zip -Force
Get-ChildItem -LiteralPath $dest | Select-Object Name, Length
