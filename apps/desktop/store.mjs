// Packs the Windows worker as an MSIX for the Microsoft Store: apps/desktop/dist/pagewatt-worker.msix.
// The Store signs the package itself after its review, so the file made here is unsigned.
// Run after build.mjs, on Windows with the Windows SDK (GitHub's windows-latest has it): node apps/desktop/store.mjs
//
// The identity comes from Partner Center (Product identity), through environment variables:
//   STORE_IDENTITY_NAME    Package/Identity/Name
//   STORE_PUBLISHER        Package/Identity/Publisher (CN=…)
//   STORE_PUBLISHER_NAME   Package/Properties/PublisherDisplayName
// The displayed name must be the one reserved in the Store: PageWatt.
// Without them, test values are used: such a package can't be submitted.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname, dist = join(here, 'dist'), layout = join(dist, 'msix');
const name = process.env.STORE_IDENTITY_NAME || 'PageWatt.Worker.Test';
const publisher = process.env.STORE_PUBLISHER || 'CN=PageWatt Test';
const publisherName = process.env.STORE_PUBLISHER_NAME || 'PageWatt';
const xml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

// The Store refuses versions that start with 0 and keeps the fourth number: 0.1.2 becomes 1.1.2.0.
const [major, minor, patch] = readFileSync(join(here, 'windows/PageWattWorker.cs'), 'utf8').match(/const string Version = "(\d+)\.(\d+)\.(\d+)"/).slice(1).map(Number);
const version = `${major + 1}.${minor}.${patch}.0`;

rmSync(layout, { recursive: true, force: true });
mkdirSync(join(layout, 'Assets'), { recursive: true });
copyFileSync(join(dist, 'pagewatt-worker.exe'), join(layout, 'pagewatt-worker.exe'));
// The icons, resized from the brand's with the .NET that ships with Windows.
const sizes = { StoreLogo: 50, Square44x44Logo: 44, Square150x150Logo: 150 };
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$src = [Drawing.Image]::FromFile($env:PW_ICON)
${Object.entries(sizes).map(([file, n]) => `$b = New-Object Drawing.Bitmap ${n}, ${n}; $g = [Drawing.Graphics]::FromImage($b); $g.InterpolationMode = 'HighQualityBicubic'; $g.DrawImage($src, 0, 0, ${n}, ${n}); $b.Save((Join-Path $env:PW_OUT '${file}.png')); $g.Dispose(); $b.Dispose()`).join('\n')}`],
  { stdio: 'inherit', env: { ...process.env, PW_ICON: join(here, '../../brand/web/icon-512.png'), PW_OUT: join(layout, 'Assets') } });

writeFileSync(join(layout, 'AppxManifest.xml'), `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:uap5="http://schemas.microsoft.com/appx/manifest/uap/windows10/5"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap uap5 rescap">
  <Identity Name="${xml(name)}" Publisher="${xml(publisher)}" Version="${version}" ProcessorArchitecture="neutral" />
  <Properties>
    <DisplayName>PageWatt</DisplayName>
    <PublisherDisplayName>${xml(publisherName)}</PublisherDisplayName>
    <Logo>Assets\\StoreLogo.png</Logo>
  </Properties>
  <Dependencies><TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.26100.0" /></Dependencies>
  <Resources><Resource Language="en-us" /></Resources>
  <Applications>
    <Application Id="Worker" Executable="pagewatt-worker.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="PageWatt" Description="Runs PageWatt AI tasks in the background, within limits set on the dashboard"
        BackgroundColor="transparent" Square150x150Logo="Assets\\Square150x150Logo.png" Square44x44Logo="Assets\\Square44x44Logo.png" />
      <Extensions>
        <uap5:Extension Category="windows.startupTask" Executable="pagewatt-worker.exe" EntryPoint="Windows.FullTrustApplication">
          <uap5:StartupTask TaskId="PageWattWorker" Enabled="false" DisplayName="PageWatt" />
        </uap5:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Capabilities>
    <Capability Name="internetClient" />
    <rescap:Capability Name="runFullTrust" />
  </Capabilities>
</Package>
`);

const kits = 'C:/Program Files (x86)/Windows Kits/10/bin';
const tool = (existsSync(kits) ? readdirSync(kits) : []).filter(v => v.startsWith('10.')).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  .map(v => `${kits}/${v}/x64/makeappx.exe`).find(existsSync);
if (!tool) throw new Error(`makeappx.exe not found (Windows SDK). The files to pack are in ${layout}.`);
execFileSync(tool, ['pack', '/o', '/d', layout, '/p', join(dist, 'pagewatt-worker.msix')], { stdio: 'inherit' });
console.log(`pagewatt-worker.msix  ${name} ${version}`);
