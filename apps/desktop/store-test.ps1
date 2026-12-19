# Installs the Store package on a throwaway machine (GitHub Actions), starts it and removes it.
# Signs a copy with a test certificate first, which is trusted on that machine only.
$ErrorActionPreference = 'Stop'
if (-not $env:GITHUB_ACTIONS) { throw 'This script trusts a test certificate and installs a package: run it on GitHub Actions only.' }
$dist = Join-Path $PSScriptRoot 'dist'
[xml]$manifest = Get-Content (Join-Path $dist 'msix\AppxManifest.xml')
$id = $manifest.Package.Identity

$cert = New-SelfSignedCertificate -Type Custom -Subject $id.Publisher -KeyUsage DigitalSignature -CertStoreLocation Cert:\CurrentUser\My `
  -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
Export-Certificate -Cert $cert -FilePath "$env:RUNNER_TEMP\test.cer" | Out-Null
Import-Certificate -FilePath "$env:RUNNER_TEMP\test.cer" -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null
$copy = "$env:RUNNER_TEMP\test.msix"
Copy-Item (Join-Path $dist 'pagewatt-worker.msix') $copy
$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin\10.*\x64\signtool.exe' | Sort-Object FullName | Select-Object -Last 1
& $signtool.FullName sign /fd SHA256 /sha1 $cert.Thumbprint $copy
if ($LASTEXITCODE) { throw 'signtool failed' }

Add-AppxPackage $copy
$package = Get-AppxPackage $id.Name
if (-not $package) { throw 'not installed' }
$data = "$env:LOCALAPPDATA\Packages\$($package.PackageFamilyName)\LocalState\Worker"
Start-Process "shell:AppsFolder\$($package.PackageFamilyName)!Worker"

# Ready when the local page answers and the browser was started from the package's own folder.
$info = $null; $log = ''
$end = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $end) {
  try { $info = Invoke-RestMethod 'http://127.0.0.1:47213/__pw/info' -TimeoutSec 3 } catch { }
  if (Test-Path "$data\worker.log") { $log = Get-Content "$data\worker.log" -Raw }
  if ($info -and $log -match 'browser started' -and (Test-Path "$data\profile\Local State")) { break }
  Start-Sleep -Milliseconds 500
}
Write-Host "package family: $($package.PackageFamilyName)"
Write-Host "info: $($info | ConvertTo-Json -Compress)"
Write-Host "log: $log"
if (-not $info) { throw 'the worker did not answer' }
if ($log -notmatch 'browser started') { throw 'the browser was not started' }
if (-not (Test-Path "$data\profile\Local State")) { throw 'the browser profile is not in the package folder' }
if ((Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction SilentlyContinue).PageWattWorker) { throw 'a startup entry was written outside the package' }

Get-Process pagewatt-worker | Stop-Process -Force
Remove-AppxPackage $package.PackageFullName
if (Get-AppxPackage $id.Name) { throw 'not removed' }
$end = (Get-Date).AddSeconds(30)
while ((Test-Path $data) -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 500 }
if (Test-Path $data) { throw 'files were left behind' }
Write-Host 'Installed, started and removed without leaving files.'
