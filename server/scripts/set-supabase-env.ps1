# Saves Supabase settings into the project's .env without showing them on screen or in chat.
# Press Enter on any prompt to keep the value already saved.
$ErrorActionPreference = 'Stop'
$envPath = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) '.env'
if (-not (Test-Path $envPath)) { New-Item -ItemType File $envPath | Out-Null }

function Read-Secret([string]$label) {
  $s = Read-Host -AsSecureString $label
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

$fields = @(
  @{ Key = 'SUPABASE_URL'; Label = 'Project URL (https://<ref>.supabase.co)'; Hidden = $false },
  @{ Key = 'SUPABASE_ANON_KEY'; Label = 'anon / publishable key'; Hidden = $true },
  @{ Key = 'SUPABASE_SERVICE_ROLE_KEY'; Label = 'service_role / secret key'; Hidden = $true },
  @{ Key = 'SUPABASE_DB_URL'; Label = 'Session pooler connection string (Connect > Session pooler, password filled in)'; Hidden = $true }
)

$lines = [System.Collections.Generic.List[string]]::new()
foreach ($l in [IO.File]::ReadAllLines($envPath)) { $lines.Add($l) }
$saved = @()
foreach ($f in $fields) {
  $v = if ($f.Hidden) { Read-Secret $f.Label } else { (Read-Host $f.Label).Trim() }
  if (-not $v) { continue }
  if ($f.Key -eq 'SUPABASE_DB_URL' -and $v -notmatch 'pooler\.supabase\.com:5432') {
    Write-Host '  Note: this is not the session pooler address (pooler.supabase.com:5432). Railway needs the session pooler.' -ForegroundColor Yellow
  }
  $i = -1
  for ($n = 0; $n -lt $lines.Count; $n++) { if ($lines[$n] -match ('^' + $f.Key + '=')) { $i = $n } }
  $entry = $f.Key + '=' + $v
  if ($i -ge 0) { $lines[$i] = $entry } else { $lines.Add($entry) }
  $saved += $f.Key
}
[IO.File]::WriteAllLines($envPath, $lines, (New-Object Text.UTF8Encoding $false))
if ($saved.Count) { Write-Host ('Saved to .env: ' + ($saved -join ', ')) -ForegroundColor Green } else { Write-Host 'Nothing changed.' }
