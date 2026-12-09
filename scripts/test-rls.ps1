# ==============================================================================
# BINUS INVENTORY - PENGUJIAN LOGIN, PERSISTENSI & ROW LEVEL SECURITY (RLS)
# Jalankan setelah `docker compose up --build -d --wait` dan `npm run seed`
# Contoh: .\scripts\test-rls.ps1 -BaseUrl http://localhost:8081
# ==============================================================================

param (
    [string]$BaseUrl = "http://localhost:8081"
)

$BaseUrl = $BaseUrl.TrimEnd('/')
$passed = 0
$failed = 0

function Assert-Step {
    param ([string]$Name, [bool]$Ok, [string]$Detail = "")
    if ($Ok) {
        Write-Host " [PASS] $Name" -ForegroundColor Green
        $script:passed++
    } else {
        Write-Host " [FAIL] $Name - $Detail" -ForegroundColor Red
        $script:failed++
    }
}

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host " UJI PERSISTENSI & RLS DUA AKUN: $BaseUrl" -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan

# 1. Login Akun A
$loginA = Invoke-RestMethod -Uri "$BaseUrl/api/auth/login" -Method Post -ContentType "application/json" -Body (@{
    email = "andi@binus.ac.id"
    password = "PasswordA123!"
} | ConvertTo-Json)
$headersA = @{ Authorization = "Bearer $($loginA.token)" }
Assert-Step "1. Login Akun A ($($loginA.user.email))" ($loginA.token.Length -gt 10)

# 2. Persistensi Data: Tambah 1 barang, logout, login lagi, cek barang masih ada
$code = "RLS-" + (Get-Random -Minimum 1000 -Maximum 9999)
$createdItem = Invoke-RestMethod -Uri "$BaseUrl/api/items" -Method Post -Headers $headersA -ContentType "application/json" -Body (@{
    name = "Barang Uji Persistensi"
    code = $code
    category = "Perlengkapan"
    location = "Ruang Uji"
    quantity = 2
    status = "available"
    description = "Item uji persistensi login-logout"
} | ConvertTo-Json)
Invoke-RestMethod -Uri "$BaseUrl/api/auth/logout" -Method Post | Out-Null

$reloginA = Invoke-RestMethod -Uri "$BaseUrl/api/auth/login" -Method Post -ContentType "application/json" -Body (@{
    email = "andi@binus.ac.id"
    password = "PasswordA123!"
} | ConvertTo-Json)
$headersA = @{ Authorization = "Bearer $($reloginA.token)" }
$allItems = Invoke-RestMethod -Uri "$BaseUrl/api/items" -Method Get -Headers $headersA
$itemFound = ($allItems | Where-Object { $_.code -eq $code }).Count -eq 1
Assert-Step "2. Persistensi item setelah keluar & masuk kembali ($code)" $itemFound
Invoke-WebRequest -Uri "$BaseUrl/api/items/$($createdItem.id)" -Method Delete -Headers $headersA -UseBasicParsing | Out-Null

# 3. Akun A baca & ubah catatannya sendiri
$notesA = Invoke-RestMethod -Uri "$BaseUrl/api/notes" -Method Get -Headers $headersA
$noteAId = $notesA[0].id
$originalTitle = $notesA[0].title
Assert-Step "3. Akun A membaca catatannya sendiri (Note #$noteAId)" ($notesA.Count -ge 1)

$updatedA = Invoke-RestMethod -Uri "$BaseUrl/api/notes/$noteAId" -Method Put -Headers $headersA -ContentType "application/json" -Body (@{
    title = "$originalTitle [Updated]"
    content = $notesA[0].content
} | ConvertTo-Json)
Assert-Step "4. Akun A mengubah catatannya sendiri (Note #$noteAId)" ($updatedA.title -eq "$originalTitle [Updated]")

# Kembalikan judul semula
Invoke-RestMethod -Uri "$BaseUrl/api/notes/$noteAId" -Method Put -Headers $headersA -ContentType "application/json" -Body (@{
    title = $originalTitle
    content = $notesA[0].content
} | ConvertTo-Json) | Out-Null

# 4. Login Akun B & uji isolasi RLS terhadap catatan Akun A
$loginB = Invoke-RestMethod -Uri "$BaseUrl/api/auth/login" -Method Post -ContentType "application/json" -Body (@{
    email = "budi@binus.ac.id"
    password = "PasswordB123!"
} | ConvertTo-Json)
$headersB = @{ Authorization = "Bearer $($loginB.token)" }
$notesB = Invoke-RestMethod -Uri "$BaseUrl/api/notes" -Method Get -Headers $headersB
$seesNoteA = ($notesB | Where-Object { $_.id -eq $noteAId }).Count -gt 0
Assert-Step "5. Daftar catatan Akun B tidak memuat catatan Akun A" (-not $seesNoteA)

try {
    Invoke-RestMethod -Uri "$BaseUrl/api/notes/$noteAId" -Method Get -Headers $headersB | Out-Null
    Assert-Step "6. Akun B ditolak membaca Note #$noteAId milik A" $false "Server tidak menolak"
} catch {
    $status = $_.Exception.Response.StatusCode.value__
    Assert-Step "6. Akun B ditolak membaca Note #$noteAId milik A (HTTP $status)" ($status -eq 404 -or $status -eq 403)
}

try {
    Invoke-RestMethod -Uri "$BaseUrl/api/notes/$noteAId" -Method Put -Headers $headersB -ContentType "application/json" -Body (@{
        title = "Percobaan Ubah B"
        content = "Seharusnya ditolak RLS"
    } | ConvertTo-Json) | Out-Null
    Assert-Step "7. Akun B ditolak mengubah Note #$noteAId milik A" $false "Server tidak menolak"
} catch {
    $status = $_.Exception.Response.StatusCode.value__
    Assert-Step "7. Akun B ditolak mengubah Note #$noteAId milik A (HTTP $status)" ($status -eq 404 -or $status -eq 403)
}

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host " HASIL UJI RLS: Sukses: $passed | Gagal: $failed" -ForegroundColor $(if ($failed -eq 0) { "Green" } else { "Red" })
Write-Host "=================================================================" -ForegroundColor Cyan
if ($failed -gt 0) { exit 1 } else { exit 0 }
