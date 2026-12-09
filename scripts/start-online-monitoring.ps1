# ==============================================================================
# BINUS INVENTORY - START ONLINE MONITORING (PROMETHEUS + GRAFANA)
# Membuat monitoring/prometheus.online.yml (di-gitignore) dan menjalankan
# Prometheus + Grafana lokal yang men-scrape URL aplikasi Render online.
#
# Contoh:
#   .\scripts\start-online-monitoring.ps1 -AppUrl "https://binus-inventory.onrender.com" -MetricsToken "TOKEN_DARI_RENDER"
# ==============================================================================

param (
    [Parameter(Mandatory = $true)]
    [string]$AppUrl,

    [Parameter(Mandatory = $false)]
    [string]$MetricsToken = ""
)

$ErrorActionPreference = "Stop"

try {
    $uri = [System.Uri]$AppUrl.Trim()
} catch {
    Write-Error "Format AppUrl tidak valid. Contoh: https://binus-inventory.onrender.com"
    exit 1
}

$scheme = $uri.Scheme
$targetHost = if ($uri.IsDefaultPort) { $uri.Host } else { "$($uri.Host):$($uri.Port)" }
$projectRoot = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $projectRoot "monitoring\prometheus.online.yml"

$authBlock = ""
if ($MetricsToken.Trim().Length -gt 0) {
    $escapedToken = $MetricsToken.Trim().Replace("'", "''")
    $authBlock = @"
    authorization:
      type: Bearer
      credentials: '$escapedToken'
"@
}

$yaml = @"
global:
  scrape_interval: 5s
  evaluation_interval: 5s

scrape_configs:
  - job_name: 'binus-inventory-backend'
    scheme: $scheme
    metrics_path: '/metrics'
$authBlock
    static_configs:
      - targets: ['$targetHost']
        labels:
          service: 'binus-inventory-backend'
          environment: 'production-render'

  - job_name: 'prometheus'
    static_configs:
      - targets: ['localhost:9090']
"@

Set-Content -Path $configPath -Value $yaml -Encoding UTF8
Write-Host "[OK] Konfigurasi Prometheus online dibuat di $configPath (target: $scheme`://$targetHost/metrics)" -ForegroundColor Green

Push-Location $projectRoot
try {
    docker compose -f compose.monitor-online.yaml up -d
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Gagal menjalankan Docker Compose monitoring online."
        exit 1
    }
} finally {
    Pop-Location
}

Write-Host ""
Write-Host "Prometheus Online : http://localhost:9090/targets" -ForegroundColor Cyan
Write-Host "Grafana Dashboard : http://localhost:3001 (login default: admin / admin123)" -ForegroundColor Cyan
Write-Host "Kirim trafik uji  : .\scripts\send-load.ps1 -BaseUrl `"$($AppUrl.TrimEnd('/'))`" -DurationSeconds 60" -ForegroundColor Yellow
