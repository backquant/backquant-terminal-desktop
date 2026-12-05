# Windows freeze probe: runs BackQuant Terminal through on screen -> closed to the tray -> opened again -> minimised,
# PhaseSec each. Every second it asks Windows whether the window is hung (IsHungAppWindow, the signal behind
# "(Not Responding)") and times how long the window takes to answer a message (SendMessageTimeout WM_NULL: the "time
# to respond" a user feels on the window); per phase it sums the CPU seconds of the main, page (renderer), GPU and
# utility processes. Also: how long from launch until the window is up, and how long a reopen from the tray takes.
# Writes summary.json, a screenshot per phase, and the app's own log into $Out.
param([Parameter(Mandatory)][string]$Exe, [string]$Label = 'app', [int]$PhaseSec = 120, [int]$LoadSec = 60, [string]$Out = 'probe-out')
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Out | Out-Null
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public static class W {
  [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  public static IntPtr Find(int pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => { int p; GetWindowThreadProcessId(h, out p); var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      if (p == pid && sb.ToString().StartsWith("BackQuant Terminal")) { found = h; return false; } return true; }, IntPtr.Zero);
    return found;
  }
}
"@
function Cpu-ByType([int]$mainPid) {
  $all = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -eq $mainPid -or $_.ParentProcessId -eq $mainPid }
  $out = @{ main = 0.0; renderer = 0.0; gpu = 0.0; utility = 0.0; other = 0.0 }
  foreach ($p in $all) {
    $type = if ($p.ProcessId -eq $mainPid) { 'main' } elseif ($p.CommandLine -match '--type=renderer') { 'renderer' } elseif ($p.CommandLine -match '--type=gpu-process') { 'gpu' } elseif ($p.CommandLine -match '--type=utility') { 'utility' } else { 'other' }
    $out[$type] += ([double]$p.KernelModeTime + [double]$p.UserModeTime) / 1e7
  }
  return $out
}
function Shot([string]$name) {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save((Join-Path $Out "$Label-$name.png")); $g.Dispose(); $bmp.Dispose()
}
function Answer-Ms {   # one WM_NULL round trip through the window's message loop, in ms (5000 = no answer in 5 s)
  $r = [IntPtr]::Zero; $sw = [Diagnostics.Stopwatch]::StartNew()
  $ok = [W]::SendMessageTimeout($h, 0, [IntPtr]::Zero, [IntPtr]::Zero, 0x2, 5000, [ref]$r)
  if ($ok -eq [IntPtr]::Zero) { return 5000 } else { return [math]::Round($sw.Elapsed.TotalMilliseconds, 1) }
}
function Until-Visible([int]$limitMs) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $limitMs) { if ($script:h -ne [IntPtr]::Zero -and [W]::IsWindowVisible($script:h)) { return $sw.ElapsedMilliseconds }; Start-Sleep -Milliseconds 100; if ($script:h -eq [IntPtr]::Zero) { $script:h = [W]::Find($proc.Id) } }
  return -1
}
$h = [IntPtr]::Zero
$proc = Start-Process -FilePath $Exe -PassThru
$startupMs = Until-Visible 60000
Start-Sleep -Seconds $LoadSec
if ($h -eq [IntPtr]::Zero) { $h = [W]::Find($proc.Id) }
if ($h -eq [IntPtr]::Zero) { throw "no BackQuant Terminal window for pid $($proc.Id)" }
$reopenMs = $null
$phases = @()
function Phase([string]$name) {
  $before = Cpu-ByType $proc.Id; $hung = 0; $samples = 0; $answers = @()
  for ($i = 0; $i -lt $PhaseSec; $i++) { if ([W]::IsHungAppWindow($h)) { $hung++ }; $answers += (Answer-Ms); $samples++; Start-Sleep -Seconds 1 }
  $sorted = $answers | Sort-Object
  $after = Cpu-ByType $proc.Id
  $cpu = @{}; foreach ($k in $after.Keys) { $cpu[$k] = [math]::Round($after[$k] - $before[$k], 1) }
  Shot $name
  $row = [ordered]@{ phase = $name; seconds = $samples; hung_seconds = $hung; visible = [W]::IsWindowVisible($h)
    answer_ms_median = $sorted[[int]($sorted.Count / 2)]; answer_ms_p95 = $sorted[[math]::Min($sorted.Count - 1, [int]($sorted.Count * 0.95))]; answer_ms_max = $sorted[-1]
    cpu_seconds = $cpu }
  Write-Host ($row | ConvertTo-Json -Compress)
  $script:phases += $row
}
Phase 'on-screen'
[W]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null   # WM_CLOSE: the app hides to the tray
Start-Sleep -Seconds 3; Phase 'closed-to-tray'
Start-Process -FilePath $Exe | Out-Null                                    # a second start shows the window again
$reopenMs = Until-Visible 30000; $reopenAnswerMs = Answer-Ms                # how long until it is back, and its first answer
Start-Sleep -Seconds 5; Phase 'opened-again'
[W]::ShowWindow($h, 6) | Out-Null                                          # SW_MINIMIZE
Start-Sleep -Seconds 3; Phase 'minimised'
[W]::ShowWindow($h, 9) | Out-Null                                          # SW_RESTORE
$log = Join-Path $env:APPDATA 'BackQuant Terminal\logs\app.log'
if (Test-Path $log) { Copy-Item $log (Join-Path $Out "$Label-app.log") }
[ordered]@{ label = $Label; exe = $Exe; startup_ms_to_window = $startupMs; reopen_ms_to_window = $reopenMs; reopen_first_answer_ms = $reopenAnswerMs; phases = $phases } | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $Out "$Label-summary.json")
Stop-Process -Id $proc.Id -Force
