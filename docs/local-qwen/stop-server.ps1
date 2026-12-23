$procs = Get-Process -Name "llama-server" -ErrorAction SilentlyContinue
if (-not $procs) {
    Write-Host "No llama-server process is running." -ForegroundColor Yellow
    exit 0
}
$procs | Stop-Process -Force
Write-Host "Stopped $($procs.Count) llama-server process(es). VRAM freed." -ForegroundColor Green
