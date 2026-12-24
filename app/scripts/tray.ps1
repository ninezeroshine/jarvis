# Jarvis Tray Launcher — тихий запуск и управление локальным ядром без консольного окна.
# Автозапуска с Windows нет (требование владельца): запускается вручную кликом по ярлыку.
param(
  [switch]$NoBrowser
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = "SilentlyContinue"
$Port = if ($env:JARVIS_PORT) { [int]$env:JARVIS_PORT } else { 4780 }
$Url = "http://127.0.0.1:$Port"
$AppDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$RootDir = (Resolve-Path (Join-Path $AppDir "..")).Path
$DataDir = Join-Path $env:LOCALAPPDATA "Jarvis"
$LogFile = Join-Path $DataDir "core.log"
$ErrFile = Join-Path $DataDir "core-error.log"
$RestartFlag = Join-Path $DataDir "restart.flag"
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
Remove-Item -Force $RestartFlag -ErrorAction SilentlyContinue

# Защита от двойного запуска: если лаунчер уже в трее — просто открываем панель в браузере.
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\JarvisTrayLauncher_$Port", [ref]$createdNew)
if (-not $createdNew) {
  if (-not $NoBrowser) { Start-Process $Url }
  exit 0
}

function Test-PortOpen([int]$p) {
  try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $ar = $tcp.BeginConnect("127.0.0.1", $p, $null, $null)
    $ok = $ar.AsyncWaitHandle.WaitOne(250, $false)
    if ($ok -and $tcp.Connected) { $tcp.EndConnect($ar); $tcp.Close(); return $true }
    $tcp.Close()
  } catch {}
  return $false
}

function New-JarvisIcon([string]$hexAccent) {
  $bmp = New-Object System.Drawing.Bitmap(32, 32)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml("#111113"))
  $ringPen = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml($hexAccent), 2.5)
  $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($hexAccent))
  $g.FillEllipse($bgBrush, 1, 1, 30, 30)
  $g.DrawEllipse($ringPen, 2.5, 2.5, 27, 27)
  $g.FillEllipse($dotBrush, 10, 10, 12, 12)
  $g.Dispose(); $bgBrush.Dispose(); $ringPen.Dispose(); $dotBrush.Dispose()
  return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

$iconLime = New-JarvisIcon "#CBF26B"
$iconAmber = New-JarvisIcon "#F5B14C"
$iconCoral = New-JarvisIcon "#FF6B5E"

$script:proc = $null
$script:shuttingDown = $false
$script:restarting = $false
$script:openedOnce = $false

function Invoke-GracefulApi([string]$endpoint) {
  try {
    Invoke-RestMethod -Uri "$Url$endpoint" -Method Post -Headers @{ "x-jarvis" = "1" } -ContentType "application/json" -Body "{}" -TimeoutSec 2 | Out-Null
    return $true
  } catch {
    return $false
  }
}

function Stop-CoreProcess([bool]$viaApi = $true) {
  if ($viaApi -and (Test-PortOpen $Port)) {
    [void](Invoke-GracefulApi "/api/system/shutdown")
    for ($i = 0; $i -lt 25; $i++) {
      if ($script:proc -and $script:proc.HasExited) { break }
      if (-not (Test-PortOpen $Port)) { break }
      Start-Sleep -Milliseconds 150
    }
  }
  if ($script:proc -and -not $script:proc.HasExited) {
    try { $script:proc.Kill() } catch {}
  }
  $script:proc = $null
}

function Exit-TrayApp {
  $script:shuttingDown = $true
  $timer.Stop()
  $tray.Visible = $false
  $tray.Dispose()
  try { $mutex.ReleaseMutex() } catch {}
  $mutex.Dispose()
  [System.Windows.Forms.Application]::ExitThread()
  [Environment]::Exit(0)
}

# Журнал ядра перед новым запуском уходит в копию с датой (core-ГГГГ-ММ-ДД-ччммсс.log), копии старше 7 дней убираются.
# Раньше Start-Process перезаписывал core.log, и след упавшего ядра пропадал при первом же перезапуске (аудит 12.12).
function Save-CoreLog([string]$file) {
  if (-not (Test-Path $file)) { return }
  $item = Get-Item $file
  if ($item.Length -eq 0) { return }
  $stamp = $item.LastWriteTime.ToString("yyyy-MM-dd-HHmmss")
  $kept = Join-Path $DataDir ("{0}-{1}.log" -f $item.BaseName, $stamp)
  try { Move-Item -LiteralPath $file -Destination $kept -Force -ErrorAction Stop } catch { }
}
function Rotate-CoreLogs {
  Save-CoreLog $LogFile
  Save-CoreLog $ErrFile
  $edge = (Get-Date).AddDays(-7)
  Get-ChildItem -LiteralPath $DataDir -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^core(-error)?-\d{4}-\d{2}-\d{2}-\d{6}\.log$' -and $_.LastWriteTime -lt $edge } |
    ForEach-Object { try { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop } catch { } }
}

function Start-CoreProcess([bool]$openBrowser) {
  $script:restarting = $false
  $tray.Icon = $iconAmber
  $tray.Text = "Jarvis — запуск…"
  $itemStatus.Text = "Статус: запуск ядра…"

  # Если web/dist ещё не собран — собираем один раз автоматически.
  if (-not (Test-Path (Join-Path $AppDir "web\dist\index.html"))) {
    Start-Process -FilePath "npm.cmd" -ArgumentList "run","build" -WorkingDirectory $AppDir -WindowStyle Hidden -Wait | Out-Null
  }

  # Если порт уже занят (например, был запущен вручную), не дублируем процесс.
  if (Test-PortOpen $Port) {
    $tray.Icon = $iconLime
    $tray.Text = "Jarvis — работает ($Url)"
    $itemStatus.Text = "Работает · :$Port"
    if ($openBrowser -and -not $NoBrowser) { Start-Process $Url }
    return
  }

  $env:JARVIS_MANAGED = "1"
  $env:JARVIS_PORT = "$Port"
  Rotate-CoreLogs
  try {
    $p = Start-Process -FilePath "node.exe" `
      -ArgumentList "core/main.ts" `
      -WorkingDirectory $AppDir `
      -WindowStyle Hidden `
      -RedirectStandardOutput $LogFile `
      -RedirectStandardError $ErrFile `
      -PassThru
    $null = $p.Handle
    $script:proc = $p
  } catch {
    $tray.Icon = $iconCoral
    $tray.Text = "Jarvis — ошибка запуска"
    $itemStatus.Text = "Ошибка запуска node.exe"
    $tray.ShowBalloonTip(4000, "Jarvis не запустился", "Не удалось запустить node.exe. Проверь установку Node 22.", [System.Windows.Forms.ToolTipIcon]::Error)
    return
  }

  # Ждём готовности HTTP-порта (до 10 с).
  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    if ($p.HasExited) { break }
    if (Test-PortOpen $Port) { $ready = $true; break }
    Start-Sleep -Milliseconds 250
  }

  if ($ready) {
    $tray.Icon = $iconLime
    $tray.Text = "Jarvis — работает ($Url)"
    $itemStatus.Text = "Работает · PID $($p.Id) · :$Port"
    if ($openBrowser -and -not $NoBrowser) {
      Start-Process $Url
      if (-not $script:openedOnce) {
        $script:openedOnce = $true
        $tray.ShowBalloonTip(2500, "Jarvis запущен", "Управление — правый клик по иконке в трее или кнопка питания в панели.", [System.Windows.Forms.ToolTipIcon]::None)
      }
    }
  } else {
    $tray.Icon = $iconCoral
    $tray.Text = "Jarvis — не отвечает"
    $itemStatus.Text = "Сбой старта — открой лог"
    $tray.ShowBalloonTip(4000, "Jarvis не ответил", "Проверь лог ядра через меню в трее.", [System.Windows.Forms.ToolTipIcon]::Error)
  }
}

# ---------- Иконка и контекстное меню в трее ----------
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $iconAmber
$tray.Text = "Jarvis — запуск…"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu.ShowImageMargin = $false

$itemOpen = New-Object System.Windows.Forms.ToolStripMenuItem("Открыть Jarvis")
$itemOpen.Font = New-Object System.Drawing.Font($itemOpen.Font, [System.Drawing.FontStyle]::Bold)
$itemOpen.add_Click({ Start-Process $Url })

$itemStatus = New-Object System.Windows.Forms.ToolStripMenuItem("Статус: запуск…")
$itemStatus.Enabled = $false

$itemRestart = New-Object System.Windows.Forms.ToolStripMenuItem("Перезапустить ядро")
$itemRestart.add_Click({
  $script:restarting = $true
  Stop-CoreProcess $true
  Start-CoreProcess $false
  $tray.ShowBalloonTip(2000, "Jarvis перезапущен", "Ядро обновлено, панель переподключится сама.", [System.Windows.Forms.ToolTipIcon]::None)
})

$itemRebuild = New-Object System.Windows.Forms.ToolStripMenuItem("Собрать интерфейс и перезапустить")
$itemRebuild.add_Click({
  $script:restarting = $true
  $tray.Icon = $iconAmber
  $tray.Text = "Jarvis — сборка интерфейса…"
  $itemStatus.Text = "Сборка интерфейса…"
  Start-Process -FilePath "npm.cmd" -ArgumentList "run","build" -WorkingDirectory $AppDir -WindowStyle Hidden -Wait | Out-Null
  Stop-CoreProcess $true
  Start-CoreProcess $false
  $tray.ShowBalloonTip(2500, "Jarvis обновлён", "Интерфейс пересобран, ядро перезапущено.", [System.Windows.Forms.ToolTipIcon]::None)
})

$itemLog = New-Object System.Windows.Forms.ToolStripMenuItem("Открыть лог ядра")
$itemLog.add_Click({
  $target = if ((Test-Path $ErrFile) -and (Get-Item $ErrFile).Length -gt 0) { $ErrFile } else { $LogFile }
  if (-not (Test-Path $target)) { [System.IO.File]::WriteAllText($target, "", [System.Text.Encoding]::UTF8) }
  Start-Process "notepad.exe" $target
})

$itemFolder = New-Object System.Windows.Forms.ToolStripMenuItem("Открыть папку Jarvis")
$itemFolder.add_Click({ Start-Process "explorer.exe" $RootDir })

$itemExit = New-Object System.Windows.Forms.ToolStripMenuItem("Выключить Jarvis")
$itemExit.add_Click({
  $script:shuttingDown = $true
  Stop-CoreProcess $true
  Exit-TrayApp
})

[void]$menu.Items.Add($itemOpen)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($itemStatus)
[void]$menu.Items.Add($itemRestart)
[void]$menu.Items.Add($itemRebuild)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($itemLog)
[void]$menu.Items.Add($itemFolder)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($itemExit)

$tray.ContextMenuStrip = $menu
$tray.add_DoubleClick({ Start-Process $Url })

# Наблюдатель: код 42 = перезапуск из веб-панели, код 0 = чистое выключение из веб-панели.
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 500
$timer.add_Tick({
  if ($script:shuttingDown -or $script:restarting) { return }
  if ($script:proc -and $script:proc.HasExited) {
    $code = $script:proc.ExitCode
    $script:proc = $null
    $wantRestart = ($code -eq 42) -or (Test-Path $RestartFlag)
    if (Test-Path $RestartFlag) { Remove-Item -Force $RestartFlag -ErrorAction SilentlyContinue }
    if ($wantRestart) {
      Start-CoreProcess $false
    } elseif ($code -eq 0) {
      Exit-TrayApp
    } else {
      $tray.Icon = $iconCoral
      $tray.Text = "Jarvis — ядро остановилось (код $code)"
      $itemStatus.Text = "Остановлен (код $code) — см. лог"
      $tray.ShowBalloonTip(4000, "Ядро Jarvis остановилось", "Код выхода $code. Можно перезапустить из меню трея.", [System.Windows.Forms.ToolTipIcon]::Warning)
    }
  }
})

Start-CoreProcess $true
$timer.Start()

try {
  [System.Windows.Forms.Application]::Run()
} finally {
  $timer.Stop()
  if (-not $script:shuttingDown) { Stop-CoreProcess $true }
  $tray.Visible = $false
  $tray.Dispose()
  try { $mutex.ReleaseMutex() } catch {}
  $mutex.Dispose()
}
