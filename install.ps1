# Установка Jarvis в папку репозитория: проверка Node, зависимости, сборка панели, ярлык.
# В систему ничего не ставится. Повторный запуск безопасен.
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$app = Join-Path $root "app"

function Stop-Install([string]$text) { Write-Host $text -ForegroundColor Red; exit 1 }

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Stop-Install "Не найден Node.js. Поставь версию 22.18 или новее: https://nodejs.org" }
$version = [version]((& node --version).TrimStart("v").Split("-")[0])
if ($version -lt [version]"22.18") { Stop-Install "Node.js $version слишком старый: нужен 22.18 или новее. https://nodejs.org" }
Write-Host "Node.js $version"

Push-Location $app
try {
  Write-Host "Ставлю зависимости…"
  & npm.cmd ci --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Stop-Install "npm ci не прошёл: причина выше" }
  Write-Host "Собираю панель…"
  & npm.cmd run build
  if ($LASTEXITCODE -ne 0) { Stop-Install "Сборка не прошла: причина выше" }
} finally { Pop-Location }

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
