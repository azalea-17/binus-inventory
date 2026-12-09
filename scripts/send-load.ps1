# ==============================================================================
# BINUS INVENTORY - PEMBANGKIT TRAFIK MONITORING (TANPA PERLU INSTALL K6)
# Mengirim request berulang ke aplikasi agar grafik Prometheus & Grafana terisi.
# Contoh: .\scripts\send-load.ps1 -BaseUrl http://localhost:8080 -DurationSeconds 30
# ==============================================================================

param (
    [string]$BaseUrl = "http://localhost:8080",
    [int]$DurationSeconds = 30,
    [int]$DelayMs = 150
)

$BaseUrl = $BaseUrl.TrimEnd('/')
Write-Host "Memulai pengiriman request ke $BaseUrl selama $DurationSeconds detik..." -ForegroundColor Cyan

$login = Invoke-RestMethod -Uri "$BaseUrl/api/auth/login" -Method Post -ContentType "application/json" -Body (@{
    email = "andi@binus.ac.id"
    password = "PasswordA123!"
} | ConvertTo-Json)
$headers = @{ Authorization = "Bearer $($login.token)" }

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$total = 0
$errors = 0

while ($sw.Elapsed.TotalSeconds -lt $DurationSeconds) {
    foreach ($endpoint in @("/api/health", "/api/items", "/api/notes")) {
        $total++
        try {
            if ($endpoint -eq "/api/health") {
                Invoke-RestMethod -Uri "$BaseUrl$endpoint" -Method Get -TimeoutSec 15 | Out-Null
            } else {
                Invoke-RestMethod -Uri "$BaseUrl$endpoint" -Method Get -Headers $headers -TimeoutSec 15 | Out-Null
            }
        } catch {
            $errors++
        }
    }
    Start-Sleep -Milliseconds $DelayMs
}

$sw.Stop()
$rps = [math]::Round($total / $sw.Elapsed.TotalSeconds, 2)
Write-Host "Selesai: $total request dalam $([math]::Round($sw.Elapsed.TotalSeconds, 1)) detik (~$rps req/s), error: $errors" -ForegroundColor Green
Write-Host "Buka Grafana di http://localhost:3001 untuk melihat dashboard." -ForegroundColor Yellow
