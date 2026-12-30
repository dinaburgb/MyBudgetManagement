<#
    Builds release\MyBudget-Windows.zip: the app, its packages, Node.js and
    MyBudget.exe, ready to unzip and run.

    Only files COMMITTED to git are packaged (git archive), so data\, logs\ and
    local secrets can never end up in the download. Commit before building.

    Usage:  powershell -ExecutionPolicy Bypass -File packaging\build-release.ps1
#>
$ErrorActionPreference = 'Stop'
$repo  = Split-Path -Parent $PSScriptRoot
$out   = Join-Path $repo 'release'
$stage = Join-Path $out 'MyBudget'
$app   = Join-Path $stage 'app'
$zip   = Join-Path $out 'MyBudget-Windows.zip'
$tar   = Join-Path $env:SystemRoot 'System32\tar.exe'
$csc   = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

function Check($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" } }

if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Force $app, (Join-Path $stage 'node') | Out-Null

Write-Host '[1/5] Exporting committed files'
$src = Join-Path $out 'src.tar'
git -C $repo archive --format=tar -o $src HEAD:myfinance; Check 'git archive'
& $tar -xf $src -C $app; Check 'tar extract'
Remove-Item $src

Write-Host '[2/5] Installing packages and building the interface'
$env:PUPPETEER_SKIP_DOWNLOAD = '1'   # the user's own Chrome or Edge is used
Push-Location $app
try {
    npm ci --no-audit --no-fund; Check 'npm ci'
    npm run build; Check 'npm run build'
    # Scripts are off: patch-package is a dev package and has already run.
    npm prune --omit=dev --ignore-scripts --no-audit --no-fund; Check 'npm prune'
} finally { Pop-Location }
foreach ($extra in 'tests', 'patches', 'client\src', 'client\index.html', 'vite.config.js', 'installation.bat', '.gitignore') {
    Remove-Item (Join-Path $app $extra) -Recurse -Force
}

Write-Host '[3/5] Adding Node.js'
$node = (Get-Command node).Source
Copy-Item $node (Join-Path $stage 'node\node.exe')
$nodeLicense = Join-Path (Split-Path $node) 'LICENSE'
if (Test-Path $nodeLicense) { Copy-Item $nodeLicense (Join-Path $stage 'node\LICENSE') }

Write-Host '[4/5] Compiling MyBudget.exe'
& $csc /nologo /target:winexe /platform:x64 /codepage:65001 /optimize+ `
    "/win32icon:$PSScriptRoot\mybudget.ico" "/out:$stage\MyBudget.exe" `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll "$PSScriptRoot\launcher.cs"; Check 'csc'
Copy-Item (Join-Path $PSScriptRoot 'README-HE.txt') $stage

Write-Host '[5/5] Creating the ZIP'
$bad = Get-ChildItem $app -Recurse -File -Include *.db, *.sqlite*, *.enc, salt.bin, .env |
    Where-Object { $_.FullName -notlike '*\node_modules\*' }
if ($bad -or (Test-Path (Join-Path $app 'data')) -or (Test-Path (Join-Path $app 'logs'))) { throw "Personal data found in the package: $bad" }
& $tar -a -c -f $zip -C $out MyBudget; Check 'zip'
Write-Host ("Done: {0} ({1:N0} MB)" -f $zip, ((Get-Item $zip).Length / 1MB))
