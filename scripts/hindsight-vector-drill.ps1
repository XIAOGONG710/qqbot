$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$pg = Join-Path $env:USERPROFILE '.pg0/installation/18.1.0/bin'
$python = Join-Path $repo 'runtime/hindsight/venv/Scripts/python.exe'
$cache = Join-Path $repo 'runtime/hindsight/hf/hub/models--intfloat--multilingual-e5-small'
foreach ($path in @($python, $cache, (Join-Path $pg 'initdb.exe'))) {
    if (!(Test-Path -LiteralPath $path)) { throw "Missing local drill prerequisite: $path" }
}
function Get-DrillPort {
    $socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $socket.Start()
    try { $socket.LocalEndpoint.Port } finally { $socket.Stop() }
}
$dbPort = Get-DrillPort
do { $apiPort = Get-DrillPort } while ($apiPort -eq $dbPort)
$root = Join-Path ([IO.Path]::GetTempPath()) ('qqbot-vector-' + [guid]::NewGuid().ToString('N'))
$pgData = Join-Path $root 'pgdata'
$hf = Join-Path $root 'hf/hub'
New-Item -ItemType Directory -Path $root, $hf | Out-Null
Write-Host "Isolated Hindsight drill: $root"
$api = $null
$pgStarted = $false
try {
    Copy-Item -LiteralPath $cache -Destination $hf -Recurse
    & (Join-Path $pg 'initdb.exe') -D $pgData -U drill -A trust -E UTF8 --no-locale | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Isolated initdb failed' }
    $pgStarted = $true
    $start = Start-Process -FilePath (Join-Path $pg 'pg_ctl.exe') -WindowStyle Hidden -PassThru `
        -ArgumentList "-D `"$pgData`" -o `"-p $dbPort -c listen_addresses=127.0.0.1`" -l `"$(Join-Path $root 'postgres.log')`" -w start" `
        -RedirectStandardOutput (Join-Path $root 'pg-start.log') -RedirectStandardError (Join-Path $root 'pg-start.err')
    if (!$start.WaitForExit(65000) -or $start.ExitCode -ne 0) { throw 'Isolated PostgreSQL failed' }
    Get-ChildItem Env: | Where-Object Name -Like 'HINDSIGHT_*' | Remove-Item
    $env:HF_HOME = Join-Path $root 'hf'
    $env:HF_HUB_CACHE = $hf
    $env:HF_HUB_OFFLINE = '1'
    $env:TRANSFORMERS_OFFLINE = '1'
    $env:PYTHONUTF8 = '1'
    $env:PYTHONUNBUFFERED = '1'
    $env:HINDSIGHT_API_HOST = '127.0.0.1'
    $env:HINDSIGHT_API_PORT = "$apiPort"
    $env:HINDSIGHT_API_DATABASE_URL = "postgresql://drill@127.0.0.1:$dbPort/postgres"
    $env:HINDSIGHT_API_LLM_PROVIDER = 'none'
    $env:HINDSIGHT_API_EMBEDDINGS_PROVIDER = 'onnx'
    $env:HINDSIGHT_API_RERANKER_PROVIDER = 'rrf'
    $env:HINDSIGHT_API_RETAIN_EXTRACTION_MODE = 'chunks'
    $env:HINDSIGHT_API_ENABLE_OBSERVATIONS = 'false'
    $env:HINDSIGHT_API_ENABLE_TEXT_SEARCH = 'false'
    $env:HINDSIGHT_API_ENABLE_TEMPORAL_RETRIEVAL = 'false'
    $env:HINDSIGHT_API_ENABLE_GRAPH_RETRIEVAL = 'false'
    $env:HINDSIGHT_API_DB_POOL_MIN_SIZE = '1'
    $env:HINDSIGHT_API_DB_POOL_MAX_SIZE = '4'
    $env:HINDSIGHT_API_READ_DB_POOL_MIN_SIZE = '1'
    $env:HINDSIGHT_API_READ_DB_POOL_MAX_SIZE = '3'
    $api = Start-Process -FilePath $python -ArgumentList '-c "from hindsight_api.main import main; main()"' -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $root 'api.log') -RedirectStandardError (Join-Path $root 'api.err')
    $base = "http://127.0.0.1:$apiPort"
    $deadline = [DateTime]::UtcNow.AddSeconds(120)
    do {
        $api.Refresh()
        if ($api.HasExited) { throw 'Isolated Hindsight exited during startup' }
        try { $health = Invoke-RestMethod "$base/health" -TimeoutSec 2 } catch { $health = $null }
        if (!$health) { Start-Sleep -Milliseconds 300 }
    } until ($health -or [DateTime]::UtcNow -ge $deadline)
    if (!$health) { throw 'Isolated Hindsight health check timed out' }
    Write-Host "Isolated Hindsight ready at $base"
    $env:QQBOT_DRILL_VECTOR_URL = $base
    if (!$env:QQBOT_LLM_API_KEY) { $env:QQBOT_LLM_API_KEY = [Environment]::GetEnvironmentVariable('QQBOT_LLM_API_KEY', 'User') }
    Push-Location (Join-Path $repo 'packages/bot')
    try {
        node --import ./test/time-zone-setup.ts --test --test-concurrency=1 --test-reporter=tap --test-name-pattern='I 隔离 Hindsight 向量' test/memory-relevance-app.test.ts test/soul-plugin.test.ts
        if ($LASTEXITCODE -ne 0) { throw 'Isolated vector drill failed' }
    } finally { Pop-Location }
} catch {
    if (Test-Path (Join-Path $root 'api.err')) { Get-Content (Join-Path $root 'api.err') -Tail 30 | Write-Host }
    throw
} finally {
    if ($api -and !$api.HasExited) {
        Get-CimInstance Win32_Process -Filter "ParentProcessId=$($api.Id)" |
            ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
        Stop-Process -Id $api.Id -ErrorAction SilentlyContinue
        $api.WaitForExit()
    }
    if ($pgStarted) { & (Join-Path $pg 'pg_ctl.exe') -D $pgData -m fast -w stop | Out-Null }
}
