# Windows update test: install 0.9.0, offer 0.9.1 from a local feed, press the app's own "Update Now", and check that
# 0.9.1 is installed, running and says it updated. Photos of the screen every 2 s from the click to the restart.
param([Parameter(Mandatory)][string]$Cur, [Parameter(Mandatory)][string]$New, [string]$Out = 'ut-out')
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Out | Out-Null
Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
function Shot([string]$name) {
  try {
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $bmp.Save((Join-Path $Out "$name.png")); $g.Dispose(); $bmp.Dispose()
  } catch { "screenshot failed: $_" }
}
function Find-Exe([int]$limitS) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.Elapsed.TotalSeconds -lt $limitS) {
    $e = Get-ChildItem "$env:LOCALAPPDATA\Programs" -Recurse -Filter 'BackQuant Terminal.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($e) { return $e.FullName }
    Start-Sleep -Seconds 2
  }
  return $null
}
# The version on disk; '' while the installer is replacing the file (read again on the next pass).
function Version([string]$exe) { try { (Get-Item $exe -ErrorAction Stop).VersionInfo.ProductVersion } catch { '' } }

$log = Join-Path $env:APPDATA 'BackQuant Terminal\logs\app.log'
try {
# 1. 0.9.0 installed; the copy its installer starts is closed so the test starts the only one.
$p = Start-Process -FilePath (Join-Path $Cur 'BackQuant-Terminal-Setup.exe') -ArgumentList '/S' -PassThru -Wait
"install 0.9.0: exit $($p.ExitCode)"
$exe = Find-Exe 180
if (-not $exe) { Get-ChildItem "$env:LOCALAPPDATA\Programs" -Recurse -Depth 2 -ErrorAction SilentlyContinue | ForEach-Object FullName; throw 'no BackQuant Terminal.exe after the 0.9.0 install' }
Start-Sleep -Seconds 5
Get-Process -Name 'BackQuant Terminal' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 3
"installed: $exe ($(Version $exe))"

# 2. The feed offers 0.9.1 at about 25 MB/s.
$feed = Start-Process -FilePath python -ArgumentList @((Join-Path $PSScriptRoot 'feed.py'), '8765', '25000000') -WorkingDirectory (Resolve-Path $New) -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 2
try { $m = (Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8765/latest.yml').Content } catch { throw "the local feed does not answer: $_" }
if ($m -is [byte[]]) { $m = [Text.Encoding]::UTF8.GetString($m) }
"feed latest.yml: $(($m -split "`n")[0])"

# 3. The app starts and offers the update by itself (15 s after start); its own "Update Now" is pressed. Windows draws
# the dialog's choices as command links, so any element named "Update Now" is invoked; failing that, the dialog is
# brought forward and Enter chooses its default, Update Now.
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Win { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); }
"@
Start-Process -FilePath $exe | Out-Null
$root = [System.Windows.Automation.AutomationElement]::RootElement
$named = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Update Now')
$clicked = $false
for ($i = 0; $i -lt 60 -and -not $clicked; $i++) {
  Start-Sleep -Seconds 2
  $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $named)
  if ($el) {
    Shot '00-dialog'
    $pattern = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
      $pattern.Invoke(); $clicked = $true; "pressed Update Now (invoke) after $($i * 2) s"
    }
  }
  if (-not $clicked -and $i -ge 15) {
    foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
      if ($w.Current.ClassName -eq '#32770' -and $w.Current.Name -like 'BackQuant Terminal*') {
        Shot '00-dialog'
        [Win]::SetForegroundWindow([IntPtr]$w.Current.NativeWindowHandle) | Out-Null
        Start-Sleep -Milliseconds 400
        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        $clicked = $true; "pressed Update Now (Enter on the dialog) after $($i * 2) s"; break
      }
    }
  }
}
if (-not $clicked) { Shot '00-no-dialog'; throw 'no "Update Now" dialog within 120 s' }

# 4. Photos every 2 s until 0.9.1 is installed and running (up to 4 min).
$sw = [Diagnostics.Stopwatch]::StartNew(); $n = 0; $done = $false
while ($sw.Elapsed.TotalSeconds -lt 240) {
  $n++; Shot ('{0:D2}' -f $n)
  $now = Find-Exe 1
  if ($now -and (Version $now) -like '0.9.1*' -and (Get-Process -Name 'BackQuant Terminal' -ErrorAction SilentlyContinue)) {
    "0.9.1 installed and running after $([int]$sw.Elapsed.TotalSeconds) s"; $done = $true; break
  }
  Start-Sleep -Seconds 2
}
Start-Sleep -Seconds 8; Shot 'zz-after'
if (Test-Path $log) { Get-Content $log | Select-String -Pattern 'app-start|update|updated' | ForEach-Object { $_.Line.Substring(0, [Math]::Min(140, $_.Line.Length)) } }
Stop-Process -Id $feed.Id -Force -ErrorAction SilentlyContinue
if (-not $done) { throw "0.9.1 not installed and running within 4 min (on disk: $(Version $exe))" }
if (-not (Select-String -Path $log -Pattern '"updated" *\{"from":"0.9.0","to":"0.9.1"\}|updated {"from":"0.9.0","to":"0.9.1"}' -Quiet)) { throw 'the app did not log that it updated from 0.9.0 to 0.9.1' }
'PASS: updated 0.9.0 -> 0.9.1 through Update Now, running, and the app says so'
} finally {
  if (Test-Path $log) { Copy-Item $log (Join-Path $Out 'app.log') -Force }
}
