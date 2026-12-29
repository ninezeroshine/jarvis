# Установка и обновление Jarvis в папке репозитория: проверка Node, зависимости, сборка панели, ярлык.
# В систему ничего не ставится. Повторный запуск безопасен: новое собирается рядом и встаёт на место, только когда готово.
param([switch]$StartCore)
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$app = Join-Path $root "app"

function Stop-Install([string]$text) { Write-Host $text -ForegroundColor Red; exit 1 }

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Stop-Install "Не найден Node.js. Поставь версию 22.18 или новее: https://nodejs.org" }
$version = [version]((& node --version).TrimStart("v").Split("-")[0])
if ($version -lt [version]"22.18") { Stop-Install "Node.js $version слишком старый: нужен 22.18 или новее. https://nodejs.org" }
Write-Host "Node.js $version"

$port = if ($env:JARVIS_PORT) { [int]$env:JARVIS_PORT } else { 4780 }
# Держим порт до конца установки, чтобы ярлык не запустил ядро посреди неё.
function Start-Guard {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
  $listener.ExclusiveAddressUse = $true
  try { $listener.Start(); $listener } catch { $null }
}
$guard = Start-Guard
if (-not $guard) {
  Write-Host "Jarvis ещё работает (порт $port занят). Дождись конца задач и выключи его: значок Jarvis у часов, правый клик, «Выключить Jarvis»." -ForegroundColor Yellow
  # Ввода нет — установщик запустила программа, и ждать ей нечего
  if ([Console]::IsInputRedirected) { Stop-Install "Установка не началась. Выключи Jarvis и повтори: powershell -ExecutionPolicy Bypass -File install.ps1" }
  Write-Host "Жду и продолжу сам. Отменить — Ctrl+C."
  while (-not ($guard = Start-Guard)) { Start-Sleep -Seconds 1 }
}
Push-Location $app
try {
  & npm.cmd run --silent setup
  if ($LASTEXITCODE -ne 0) { exit 1 }
} finally {
  $guard.Stop()
  Pop-Location
}

if ($StartCore) {
  Push-Location $app
  try { & npm.cmd start } finally { Pop-Location }
  exit $LASTEXITCODE
}

$link = Join-Path $root "Jarvis.lnk"
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
$shortcut.TargetPath = Join-Path $env:WINDIR "System32\wscript.exe"
$shortcut.Arguments = '"' + (Join-Path $root "Jarvis.vbs") + '"'
$shortcut.WorkingDirectory = $root
$shortcut.IconLocation = Join-Path $app "scripts\jarvis.ico"
$shortcut.Save()

Write-Host ""
Write-Host "Подписки (хватит одной):"
foreach ($p in @(
    @{ Name = "Claude"; Command = "claude"; Install = "npm install -g @anthropic-ai/claude-code, потом claude auth login" },
    @{ Name = "ChatGPT"; Command = "codex"; Install = "npm install -g @openai/codex, вход — кнопкой в панели" },
    @{ Name = "Gemini"; Command = "agy"; Install = "https://antigravity.google/docs/cli/install" })) {
  if (Get-Command $p.Command -ErrorAction SilentlyContinue) { Write-Host "  $($p.Name): программа найдена" -ForegroundColor Green }
  else { Write-Host "  $($p.Name): нет. $($p.Install)" }
}
Write-Host ""
Write-Host "Готово. Запуск — ярлык $link или npm start в папке app."
