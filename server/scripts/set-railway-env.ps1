# Copies the server's secrets from the root .env to the Railway service, without showing them.
# Run from the repo root:  powershell -ExecutionPolicy Bypass -File server/scripts/set-railway-env.ps1
# Needs the Railway CLI signed in (this script runs `railway login` if it isn't).

$ErrorActionPreference = 'Continue'  # native tools write warnings to stderr; exit codes are checked instead
$ProjectId = 'b07cdceb-a9e2-4af7-8bbe-d65bde8d6757'   # Hobby Projects
$ServiceId = 'ef063d15-0589-41ea-913d-47e83ec6dac1'   # crewbot-api
$Environment = 'production'

# Keys copied from .env when present. SERVER_URL, APP_URL and LOCAL_DOCKER are set separately (not secret).
$Keys = @(
  'XAI_API_KEY', 'XAI_MODEL', 'XAI_VOICE_MODEL', 'XAI_STT_MODEL',
  'COMPOSIO_API_KEY', 'ORGO_API_KEY', 'ORGO_WORKSPACE_ID', 'ORGO_RAM_GB', 'ORGO_CPU', 'ORGO_RESOLUTION',
  'GEMINI_API_KEY',
  'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL'
)

function Invoke-Railway { if (Get-Command railway -ErrorAction SilentlyContinue) { & railway @args } else { & npx -y @railway/cli @args } }

Invoke-Railway whoami *> $null
if ($LASTEXITCODE -ne 0) { Invoke-Railway login; if ($LASTEXITCODE -ne 0) { throw 'Railway sign-in failed.' } }
Invoke-Railway link --project $ProjectId --service $ServiceId --environment $Environment *> $null
if ($LASTEXITCODE -ne 0) { throw 'Could not link the Railway project.' }

$envFile = Join-Path (Get-Location) '.env'
if (-not (Test-Path $envFile)) { throw 'Run this from the repo root (no .env here).' }
$values = @{}
foreach ($line in Get-Content $envFile) {
  if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*)$') {
    $v = $Matches[2].Trim()
    if ($v.Length -ge 2 -and (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'")))) { $v = $v.Substring(1, $v.Length - 2) }
    if ($Keys -contains $Matches[1] -and $v) { $values[$Matches[1]] = $v }
  }
}

# SESSION_SECRET must match the local one: it encrypts the vault secrets, so migrated secrets only decrypt with it.
foreach ($line in Get-Content $envFile) { if ($line -match '^\s*SESSION_SECRET\s*=\s*(.+)$') { $values['SESSION_SECRET'] = $Matches[1].Trim().Trim('"').Trim("'") } }
if (-not $values.ContainsKey('SESSION_SECRET')) {
  $bytes = New-Object byte[] 48
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $values['SESSION_SECRET'] = [Convert]::ToBase64String($bytes)
}

# The server reads DATABASE_URL; point it at the Supabase pooler (without it the image tries a local embedded database).
if ($values.ContainsKey('SUPABASE_DB_URL')) { $values['DATABASE_URL'] = $values['SUPABASE_DB_URL'] }

$emails = Read-Host 'Email address(es) allowed to sign up, comma-separated'
if ($emails.Trim()) { $values['ALLOWED_EMAILS'] = $emails.Trim() }

$setArgs = @()
foreach ($k in $values.Keys) { $setArgs += '--set'; $setArgs += "$k=$($values[$k])" }
Invoke-Railway variables --service $ServiceId --environment $Environment --skip-deploys @setArgs *> $null
if ($LASTEXITCODE -ne 0) { throw 'Setting the variables failed.' }

Write-Host "Set on Railway: $((($values.Keys) | Sort-Object) -join ', ')"
$missing = $Keys | Where-Object { -not $values.ContainsKey($_) }
if ($missing) { Write-Host "Not in .env (skipped): $($missing -join ', ')" }
