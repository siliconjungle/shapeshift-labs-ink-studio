# radbroru-mbk: set every cache / temp variable to the configured drive and (with -Check) verify the install.
#   . "<skill>\scripts\setup_env.ps1"          # dot-source: variables stay set in this PowerShell
#   & "<skill>\scripts\setup_env.ps1" -Check   # run all checks (drive, venvs, torch CUDA, GPU memory, weights, the 4-bit patch)
param([switch]$Check)
$skill = Split-Path -Parent $PSScriptRoot
$cfgPath = if ($env:MBK_CONFIG) { $env:MBK_CONFIG } else { Join-Path $skill 'config.json' }
if (-not (Test-Path $cfgPath)) { Copy-Item (Join-Path $skill 'config.example.json') $cfgPath; Write-Host "[mbk] created $cfgPath from config.example.json - replace every placeholder path (F:/path/to/...) in it"; return }
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
$drive = if ($cfg.required_drive) { ($cfg.required_drive.TrimEnd(':', '\', '/') + ':').ToUpper() } else { 'F:' }
if ($drive -in @('C:', 'D:')) { Write-Error "required_drive $drive is not allowed (C: and D: can never be used)."; return }
if (-not (Test-Path "$drive\")) { Write-Error "Drive $drive is not connected. Plug the drive in. Do NOT fall back to C:, D: or another drive."; return }
$py = $cfg.kimodo_python
if (-not (Test-Path $py)) { Write-Error "kimodo_python not found: $py (fix config.json)"; return }
$env:MBK_CONFIG = $cfgPath
$env:PYTHONDONTWRITEBYTECODE = '1'
& $py -B (Join-Path $PSScriptRoot 'mbk_env.py') --format ps1 | Out-String | Invoke-Expression
Write-Host "[mbk] cache variables set (HF_HOME=$env:HF_HOME, TEMP=$env:TEMP)"
if ($Check) { & $py -B (Join-Path $PSScriptRoot 'mbk_env.py') --check }
