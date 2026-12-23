param(
    [int]$Port = 18080,
    [int]$Ctx = 131072,
    [int]$Ncmoe = 22,
    [int]$Threads = 8,
    [int]$ThreadsBatch = 16,
    [string]$Alias = "claude-fable-5-2,qwen4-35b-a3b",
    [ValidateSet("off", "low", "high", "xhigh")]
    [string]$ReasoningEffort = "low",
    [string]$ModelPath = "",
    [string]$MmprojPath = "",
    [switch]$NoVision,
    [switch]$NoMtp
)

$ErrorActionPreference = "Stop"

$Root = $PSScriptRoot
$ServerExe = Join-Path $Root "llama-cpp\llama-server.exe"
$ModelFile = if ($ModelPath) {
    $ModelPath
} else {
    Join-Path $Root "models\Qwen4-35B-A3B-GGUF\UD-IQ4_XS\Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf"
}
$MmprojFile = if ($MmprojPath) {
    $MmprojPath
} else {
    Join-Path $Root "models\Qwen4-35B-A3B-GGUF\mmproj-BF16.gguf"
}
$TemplateFile = Join-Path $Root "qwen4-claude.jinja"

if (-not (Test-Path $ServerExe)) { throw "Not found: $ServerExe" }
if (-not (Test-Path $ModelFile)) { throw "Not found: $ModelFile" }

# Check if already healthy on this port
try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
    if ($resp.StatusCode -eq 200) {
        Write-Host "llama-server is already running on http://127.0.0.1:$Port" -ForegroundColor Green
        exit 0
    }
} catch {}

$argsList = @(
    "--model", $ModelFile,
    "--alias", $Alias,
    "--load-mode", "mmap",
    "--lazy-mode", "on",
    "-ngl", "99",
    "-ncmoe", "$Ncmoe",
    "-fit", "off",
    "-t", "$Threads",
    "-tb", "$ThreadsBatch",
    "-c", "$Ctx",
    "-fa", "on",
    "-ctk", "q8_0",
    "-ctv", "q8_0",
    "--jinja",
    "--parallel", "1",
    "--host", "127.0.0.1",
    "--port", "$Port"
)

if (Test-Path $TemplateFile) {
    $argsList += @("--chat-template-file", $TemplateFile)
}

if (-not $NoVision -and (Test-Path $MmprojFile)) {
    $argsList += @("--mmproj", $MmprojFile, "--no-mmproj-offload")
}

if (-not $NoMtp) {
    $argsList += @("--spec-type", "draft-mtp", "--spec-draft-n-max", "2")
}

if ($ReasoningEffort -eq "off") {
    $argsList += @("--reasoning", "off", "--temp", "0.7", "--top-p", "0.8", "--top-k", "20", "--min-p", "0.0", "--presence-penalty", "1.5")
} else {
    $argsList += @("--reasoning", "on", "--reasoning-effort", $ReasoningEffort, "--temp", "1.0", "--top-p", "0.95", "--top-k", "20", "--min-p", "0.0")
}

Write-Host "Starting Qwen4-35B-A3B on http://127.0.0.1:$Port" -ForegroundColor Cyan
Write-Host "Config: ctx=$Ctx | ncmoe=$Ncmoe | threads=$Threads/$ThreadsBatch | reasoning=$ReasoningEffort | vision=$(-not $NoVision) | mtp=$(-not $NoMtp)" -ForegroundColor DarkGray

& $ServerExe @argsList
