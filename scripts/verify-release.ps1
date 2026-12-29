$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$desktopPkg = Get-Content (Join-Path $repoRoot 'apps\desktop\package.json') -Raw | ConvertFrom-Json
$ver = $desktopPkg.version

$unpackedDir = Join-Path $repoRoot 'apps\desktop\release\win-unpacked'
$exePath = Join-Path $unpackedDir 'Lite Code.exe'
$setupPath = Join-Path $repoRoot "apps\desktop\release\Lite-Code-Setup-$ver.exe"
$portablePath = Join-Path $repoRoot "apps\desktop\release\Lite-Code-Portable-$ver.exe"

Write-Host "[verify:release] Verifying Lite Code v$ver artifacts..."

# 1. Verify PE RT_GROUP_ICON frames inside Lite Code.exe
$reseditCandidates = Get-ChildItem -Path (Join-Path $repoRoot 'node_modules\.pnpm') -Directory -Filter 'resedit@*' -ErrorAction SilentlyContinue
if ($reseditCandidates) {
  $reseditDir = Join-Path $reseditCandidates[0].FullName 'node_modules\resedit'
  $exeJs = $exePath -replace '\\', '/'
  $reseditJs = $reseditDir -replace '\\', '/'
  node -e "const fs=require('fs'); const ResEdit=require('$reseditJs'); const exe=ResEdit.NtExecutable.from(fs.readFileSync('$exeJs')); const res=ResEdit.NtExecutableResource.from(exe); const groups=ResEdit.Resource.IconGroupEntry.fromEntries(res.entries); console.log('PE_ICON_GROUPS=' + groups.length + ' FIRST_GROUP_FRAMES=' + (groups[0]?.icons?.length ?? 0));"
}

# 2. Smoke-test packaged Lite Code.exe in an isolated temporary home
$tmpHome = Join-Path ([System.IO.Path]::GetTempPath()) ("lite-code-smoke-" + [System.Guid]::NewGuid().ToString('N').Substring(0,8))
$tmpUserData = Join-Path $tmpHome 'userdata'
New-Item -ItemType Directory -Path $tmpUserData -Force | Out-Null

$beforeFiles = (Get-ChildItem -Path $unpackedDir | Select-Object -ExpandProperty Name) -join ','

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exePath
$psi.Arguments = "--user-data-dir=`"$tmpUserData`""
$psi.WorkingDirectory = $unpackedDir
$psi.UseShellExecute = $false
$psi.EnvironmentVariables['LITE_AGENT_HOME'] = $tmpHome
$psi.EnvironmentVariables['LITE_AGENT_PORT'] = '19321'
$psi.EnvironmentVariables['LITE_AGENT_DISABLE_AUTO_UPDATE'] = '1'

$proc = [System.Diagnostics.Process]::Start($psi)
try {
    $healthy = $false
    $healthBody = ''
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 400
        try {
            $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:19321/health' -UseBasicParsing -TimeoutSec 2
            if ($resp.StatusCode -eq 200) {
                $healthy = $true
                $healthBody = $resp.Content
                break
            }
        } catch {}
    }
    Write-Host ("PROCESS_ALIVE={0} HEALTHY={1} BODY={2}" -f (-not $proc.HasExited), $healthy, $healthBody)
    if (-not $healthy) { throw "Health check failed" }

    node -e "
      (async () => {
        const ws = new WebSocket('ws://127.0.0.1:19321');
        await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
        const call = (method, params={}) => new Promise((res, rej) => {
          const id = 't_' + Math.random().toString(36).slice(2);
          const fn = (ev) => { const m = JSON.parse(String(ev.data)); if (m.id === id) { ws.removeEventListener('message', fn); m.ok ? res(m.result) : rej(new Error(m.error)); } };
          ws.addEventListener('message', fn);
          ws.send(JSON.stringify({ id, method, params }));
        });
        const boot = await call('app.bootstrap');
        console.log('LIVE_RPC_BOOTSTRAP version=' + boot.version + ' expected=' + '$ver');
        if (boot.version !== '$ver') process.exit(2);
        ws.close();
      })().catch(e => { console.error(e); process.exit(1); });
    "
    if ($LASTEXITCODE -ne 0) { throw "Live RPC check failed" }

    $afterFiles = (Get-ChildItem -Path $unpackedDir | Select-Object -ExpandProperty Name) -join ','
    Write-Host ("UNPACKED_DIR_CLEAN={0}" -f ($beforeFiles -eq $afterFiles))
} finally {
    if (-not $proc.HasExited) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
    Get-Process -Name 'Lite Code' -ErrorAction SilentlyContinue | Where-Object { $p = $_.Path; $p -and $p.StartsWith($unpackedDir, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400
    Remove-Item -Recurse -Force $tmpHome -ErrorAction SilentlyContinue
}

# 3. Print sizes and SHA-256 hashes of all 3 artifacts
foreach ($p in @($exePath, $setupPath, $portablePath)) {
    if (Test-Path $p) {
        $fi = Get-Item $p
        $h = (Get-FileHash -Algorithm SHA256 -Path $p).Hash
        Write-Host ("ARTIFACT | {0} | {1:N2} MB ({2} bytes) | SHA256: {3}" -f $fi.Name, ($fi.Length / 1MB), $fi.Length, $h)
    }
}
