$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
$Port = if ($env:LOCAL_LLM_PORT) { [int]$env:LOCAL_LLM_PORT } else { 18080 }
$ReasoningEffort = if ($env:LOCAL_LLM_REASONING) { $env:LOCAL_LLM_REASONING } else { "low" }
$BaseUrl = "http://127.0.0.1:$Port"

function Test-LlamaHealth {
    try {
        $r = Invoke-WebRequest -Uri "$BaseUrl/health" -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
        return ($r.StatusCode -eq 200)
    } catch {
        return $false
    }
}

if (-not (Test-LlamaHealth)) {
    if ($env:LOCAL_LLM_NO_AUTOSTART -eq "1") {
        Write-Error "Local llama-server is not running at $BaseUrl. Run $(Join-Path $Root 'start-server.ps1') first."
        exit 1
    }
    Write-Host "Starting local Qwen4-35B-A3B server in background window..." -ForegroundColor Cyan
    $startScript = Join-Path $Root "start-server.ps1"
    Start-Process powershell.exe -WindowStyle Minimized -ArgumentList @(
        "-NoExit", "-ExecutionPolicy", "Bypass", "-File", "`"$startScript`"",
        "-Port", "$Port", "-ReasoningEffort", "$ReasoningEffort"
    ) | Out-Null

    $deadline = (Get-Date).AddSeconds(90)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
        if (Test-LlamaHealth) { break }
    }
    if (-not (Test-LlamaHealth)) {
        Write-Error "Timed out waiting for llama-server at $BaseUrl"
        exit 1
    }
    Write-Host "Local Qwen4-35B-A3B server is READY ($BaseUrl)." -ForegroundColor Green
}

# Build/use local Claude Code override settings file so ~/.claude/settings.json is never modified
$SettingsFile = Join-Path $Root "claude-local-settings.json"
if ($Port -ne 18080 -or -not (Test-Path $SettingsFile)) {
    $SettingsFile = Join-Path $Root "claude-local-settings.$Port.json"
    $cfg = @{
        model = "claude-fable-5-2"
        env = @{
            ANTHROPIC_BASE_URL = $BaseUrl
            ANTHROPIC_AUTH_TOKEN = "local-qwen4"
            ANTHROPIC_API_KEY = ""
            ANTHROPIC_MODEL = "claude-fable-5-2"
            ANTHROPIC_DEFAULT_FABLE_MODEL = "claude-fable-5-2"
            ANTHROPIC_DEFAULT_SONNET_MODEL = "claude-fable-5-2"
            ANTHROPIC_DEFAULT_OPUS_MODEL = "claude-fable-5-2"
            ANTHROPIC_DEFAULT_HAIKU_MODEL = "claude-fable-5-2"
            CLAUDE_CODE_ATTRIBUTION_HEADER = "0"
            CLAUDE_CODE_AUTO_COMPACT_WINDOW = "100000"
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
            API_TIMEOUT_MS = "600000"
        }
    } | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($SettingsFile, $cfg, (New-Object System.Text.UTF8Encoding($false)))
}

# Also override process env vars in this invocation (and restore on exit)
$envKeys = @(
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_ATTRIBUTION_HEADER",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "API_TIMEOUT_MS"
)
$saved = @{}
foreach ($k in $envKeys) {
    $saved[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
}

try {
    $env:ANTHROPIC_BASE_URL = $BaseUrl
    $env:ANTHROPIC_AUTH_TOKEN = "local-qwen4"
    $env:ANTHROPIC_API_KEY = ""
    $env:ANTHROPIC_MODEL = "claude-fable-5-2"
    $env:ANTHROPIC_DEFAULT_FABLE_MODEL = "claude-fable-5-2"
    $env:ANTHROPIC_DEFAULT_SONNET_MODEL = "claude-fable-5-2"
    $env:ANTHROPIC_DEFAULT_OPUS_MODEL = "claude-fable-5-2"
    $env:ANTHROPIC_DEFAULT_HAIKU_MODEL = "claude-fable-5-2"
    $env:CLAUDE_CODE_ATTRIBUTION_HEADER = "0"
    $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW = "100000"
    $env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
    $env:API_TIMEOUT_MS = "600000"

    if ($args -and $args.Count -gt 0) {
        & claude --settings $SettingsFile @args
    } else {
        & claude --settings $SettingsFile
    }
    exit $LASTEXITCODE
} finally {
    foreach ($k in $envKeys) {
        [Environment]::SetEnvironmentVariable($k, $saved[$k], "Process")
    }
}
