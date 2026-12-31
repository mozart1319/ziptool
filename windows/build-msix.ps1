# Build, pack and sign the Moza ZipTool Store MSIX on a Windows machine.
# Identity values come from AppxManifest.xml (Partner Center reservation).
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$project = Join-Path $repoRoot "windows/MozaZipToolHost/MozaZipToolHost.csproj"
$packageDir = Join-Path $repoRoot "windows/package"
$payloadDir = Join-Path $repoRoot "windows/package-payload"
$outDir = Join-Path $repoRoot "windows/out"

[xml]$manifest = Get-Content -Raw (Join-Path $packageDir "AppxManifest.xml")
$identity = $manifest.Package.Identity
$packageId = $identity.Name
$publisher = $identity.Publisher
$version = $identity.Version
Write-Host "Identity: Name=$packageId Publisher=$publisher Version=$version"

if (Test-Path $payloadDir) { Remove-Item $payloadDir -Recurse -Force }
if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $payloadDir, $outDir | Out-Null

Write-Host "Publishing host..."
dotnet publish $project -c Release -o $payloadDir
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

Copy-Item (Join-Path $packageDir "AppxManifest.xml") $payloadDir
Copy-Item (Join-Path $packageDir "Assets") $payloadDir -Recurse

$kitRoots = @("${env:ProgramFiles(x86)}\Windows Kits\10\bin", "$env:ProgramFiles\Windows Kits\10\bin")
function Find-KitTool([string]$name) {
  $hits = foreach ($root in $kitRoots) {
    if (Test-Path $root) { Get-ChildItem -Path $root -Recurse -Filter $name -ErrorAction SilentlyContinue }
  }
  $hits | Where-Object { $_.FullName -match '\\x64\\' } | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
$makeappx = Find-KitTool "makeappx.exe"
$signtool = Find-KitTool "signtool.exe"
if (-not $makeappx) { throw "makeappx.exe not found under Windows Kits" }
if (-not $signtool) { throw "signtool.exe not found under Windows Kits" }
Write-Host "makeappx: $makeappx"
Write-Host "signtool: $signtool"

$certPassword = [guid]::NewGuid().ToString("N")
$pfxPath = Join-Path $env:RUNNER_TEMP "ziptool-dev.pfx"
$cerPath = Join-Path $env:RUNNER_TEMP "ziptool-dev.cer"
$securePassword = ConvertTo-SecureString -String $certPassword -Force -AsPlainText
$cert = New-SelfSignedCertificate -Type Custom -Subject $publisher -KeyUsage DigitalSignature -FriendlyName "Moza ZipTool Store Dev" -CertStoreLocation "Cert:\CurrentUser\My" -TextExtension @("2.5.29.37={text}1.3.6.1.5.5.7.3.3", "2.5.29.19={text}")
Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $securePassword | Out-Null
Export-Certificate -Cert $cert -FilePath $cerPath -Type CERT | Out-Null

$msixName = "MozaZipTool_${version}_x64.msix"
$msixPath = Join-Path $outDir $msixName
Write-Host "Packing $msixPath ..."
& $makeappx pack /d $payloadDir /p $msixPath /o
if ($LASTEXITCODE -ne 0) { throw "makeappx pack failed with exit code $LASTEXITCODE" }

Write-Host "Signing..."
& $signtool sign /fd SHA256 /f $pfxPath /p $certPassword $msixPath
if ($LASTEXITCODE -ne 0) { throw "signtool sign failed with exit code $LASTEXITCODE" }

$hash = Get-FileHash -Algorithm SHA256 -Path $msixPath
$size = (Get-Item $msixPath).Length
$info = @(
  "PackageId=$packageId",
  "Publisher=$publisher",
  "PublisherDisplayName=$($manifest.Package.Properties.PublisherDisplayName)",
  "DisplayName=$($manifest.Package.Properties.DisplayName)",
  "Version=$version",
  "MsixFile=$msixName",
  "SizeBytes=$size",
  "Sha256=$($hash.Hash)",
  "CertSubject=$($cert.Subject)",
  "CertThumbprint=$($cert.Thumbprint)",
  "BuiltUtc=$((Get-Date).ToUniversalTime().ToString('o'))"
)

Write-Host "Install test (best effort)..."
try {
  Import-Certificate -FilePath $cerPath -CertStoreLocation "Cert:\LocalMachine\TrustedPeople" | Out-Null
  Add-AppxPackage -Path $msixPath -ForceApplicationShutdown -ErrorAction Stop
  $pkg = Get-AppxPackage -Name $packageId -ErrorAction Stop
  $info += "InstalledPackageFullName=$($pkg.PackageFullName)"
  $exePath = Join-Path $pkg.InstallLocation "MozaZipTool.exe"
  $proc = Start-Process -FilePath $exePath -PassThru
  Start-Sleep -Seconds 6
  if ($proc.HasExited) {
    $info += "InstallTest=LAUNCH_EXITED ExitCode=$($proc.ExitCode)"
  } else {
    $info += "InstallTest=RUNNING Pid=$($proc.Id)"
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-AppxPackage -Package $pkg.PackageFullName -ErrorAction SilentlyContinue
} catch {
  $info += "InstallTest=FAILED Error=$($_.Exception.Message)"
}

$infoPath = Join-Path $outDir "build-info.txt"
$info | Set-Content -Path $infoPath -Encoding UTF8
Write-Host "---- build-info.txt ----"
$info | ForEach-Object { Write-Host $_ }
Write-Host "MSIX ready: $msixPath ($size bytes, SHA256 $($hash.Hash))"
