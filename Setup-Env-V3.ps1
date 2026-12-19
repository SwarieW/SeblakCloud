$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (Test-Path '.env.v3') { Write-Host '.env.v3 sudah ada, tidak ditimpa.'; exit 0 }
$old = Get-Content 'docker-compose.yml' -Raw
function Get-Old([string]$key) {
  $m = [regex]::Match($old, '(?m)^\s*' + [regex]::Escape($key) + ':\s*([^\r\n#]+)')
  if (!$m.Success) { throw "Tidak menemukan $key. Isi .env.v3 manual dari .env.v3.example." }
  $v = $m.Groups[1].Value.Trim().Trim('"').Trim("'")
  if ($v -notmatch '^[A-Za-z0-9_.-]+$') { throw "Nilai $key memakai karakter khusus atau variabel. Isi .env.v3 manual dari contoh." }
  return $v
}
function New-Secret {
  $b = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($b) } finally { $rng.Dispose() }
  return [BitConverter]::ToString($b).Replace('-', '').ToLowerInvariant()
}
$pu = Get-Old 'POSTGRES_USER'
$pp = Get-Old 'POSTGRES_PASSWORD'
$pd = Get-Old 'POSTGRES_DB'
$mu = Get-Old 'MONGO_INITDB_ROOT_USERNAME'
$mp = Get-Old 'MONGO_INITDB_ROOT_PASSWORD'
$jwt = New-Secret
$admin = New-Secret
@"
POSTGRES_USER=$pu
POSTGRES_PASSWORD=$pp
POSTGRES_DB=$pd
MONGO_USER=$mu
MONGO_PASSWORD=$mp
MONGO_DB=canteen_db
MONGO_URI=mongodb://${mu}:${mp}@main-db:27017/canteen_db?authSource=admin
JWT_SECRET=$jwt
ADMIN_REGISTER_KEY=$admin
MENU_COLLECTION=menuitems
ORDER_COLLECTION=orders
FIFO_VISIBLE_LIMIT=3
COOKIE_SECURE=false
BIND_ADDR=127.0.0.1
"@ | Set-Content '.env.v3' -Encoding Ascii
Write-Host 'File .env.v3 berhasil dibuat. Buka file untuk melihat ADMIN_REGISTER_KEY. Jangan bagikan file tersebut.'
