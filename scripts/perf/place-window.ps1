# List monitors (physical pixels + DPI scale) or move/resize the Strata window
# onto one of them, without activating it (so focus stays where it is).
#
#   powershell -File scripts/perf/place-window.ps1                  # list monitors
#   powershell -File scripts/perf/place-window.ps1 -Monitor 1 -Width 1920 -Height 1080
#   powershell -File scripts/perf/place-window.ps1 -Monitor 0 -Width 2560 -Height 1400 -Focus
#   powershell -File scripts/perf/place-window.ps1 -State minimize|restore|unfocus
#
# -State minimize/restore drive the window's show state; -State unfocus hands
# foreground to the desktop shell window so Strata stays visible but loses
# focus (the "another window has focus" scenario).
#
# Width/Height are physical pixels on that monitor (a 2560x1400 window on a
# 150% monitor is a 1707x933 CSS viewport). The script is DPI-aware
# (SetProcessDpiAwareness(2)); without that, PowerShell's window coordinates
# are virtualised and land in the wrong place at 150%.

param(
  [int]$Monitor = -1,
  [int]$Width = 0,
  [int]$Height = 0,
  [switch]$Focus,
  [string]$State = ""
)

$ErrorActionPreference = "Stop"
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win {
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmon, int type, out uint x, out uint y);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  // Windows only lets the foreground owner hand focus over; a synthetic Alt
  // press first is the documented workaround for scripted activation.
  public static void Activate(IntPtr hWnd) { keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); SetForegroundWindow(hWnd); }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr hmon, ref MONITORINFO info);
  public delegate bool MonitorEnumProc(IntPtr hmon, IntPtr hdc, ref RECT rect, IntPtr data);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int Size; public RECT Monitor; public RECT Work; public uint Flags; }
  public static System.Collections.Generic.List<IntPtr> Monitors() {
    var list = new System.Collections.Generic.List<IntPtr>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr h, IntPtr d, ref RECT r, IntPtr p) => { list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
}
"@
[void][Win]::SetProcessDpiAwareness(2)

$monitors = @()
foreach ($h in [Win]::Monitors()) {
  $info = New-Object Win+MONITORINFO
  $info.Size = [Runtime.InteropServices.Marshal]::SizeOf($info)
  [void][Win]::GetMonitorInfo($h, [ref]$info)
  $dx = 0; $dy = 0
  [void][Win]::GetDpiForMonitor($h, 0, [ref]$dx, [ref]$dy)
  $monitors += [pscustomobject]@{
    Handle = $h; Left = $info.Monitor.Left; Top = $info.Monitor.Top
    Width = $info.Monitor.Right - $info.Monitor.Left; Height = $info.Monitor.Bottom - $info.Monitor.Top
    Scale = $dx / 96; Primary = ($info.Flags -band 1) -eq 1
  }
}

# Process.MainWindowHandle can point at the single-instance helper window once
# the app window is minimized, so find the Tauri window by class and title.
$hwnd = [Win]::FindWindow("Tauri Window", "Strata")
$strata = if ($hwnd -ne [IntPtr]::Zero) { $true } else { $null }
if ($State) {
  if (-not $strata) { throw "Strata window not found" }
  switch ($State) {
    "minimize" { [void][Win]::ShowWindow($hwnd, 6) }
    "restore" { [void][Win]::ShowWindow($hwnd, 9) }
    "unfocus" { [void][Win]::SetForegroundWindow([Win]::GetShellWindow()) }
    default { throw "unknown -State $State" }
  }
  "strata: $State"
  exit 0
}
if ($Monitor -lt 0) {
  $i = 0
  foreach ($m in $monitors) {
    "monitor {0}: {1}x{2} at ({3},{4}) scale {5:N2}{6}" -f $i, $m.Width, $m.Height, $m.Left, $m.Top, $m.Scale, $(if ($m.Primary) { " primary" } else { "" })
    $i++
  }
  if ($strata) {
    $r = New-Object Win+RECT
    [void][Win]::GetWindowRect($hwnd, [ref]$r)
    "strata window: {0}x{1} at ({2},{3})" -f ($r.Right - $r.Left), ($r.Bottom - $r.Top), $r.Left, $r.Top
  }
  exit 0
}

if (-not $strata) { throw "Strata window not found" }
$m = $monitors[$Monitor]
$w = if ($Width -gt 0) { $Width } else { $m.Width }
$h = if ($Height -gt 0) { $Height } else { $m.Height }
$x = $m.Left + [int](($m.Width - $w) / 2)
$y = $m.Top + [int](($m.Height - $h) / 2)
# SWP_NOZORDER (0x4) | SWP_NOACTIVATE (0x10)
[void][Win]::SetWindowPos($hwnd, [IntPtr]::Zero, $x, $y, $w, $h, 0x14)
# Crossing to a monitor with a different DPI rescales the window once more
# (WM_DPICHANGED); a second placement on the new monitor settles the size.
$r = New-Object Win+RECT
[void][Win]::GetWindowRect($hwnd, [ref]$r)
if (($r.Right - $r.Left) -ne $w -or ($r.Bottom - $r.Top) -ne $h) {
  [void][Win]::SetWindowPos($hwnd, [IntPtr]::Zero, $x, $y, $w, $h, 0x14)
}
if ($Focus) { [Win]::Activate($hwnd) }
$r = New-Object Win+RECT
[void][Win]::GetWindowRect($hwnd, [ref]$r)
"strata window: {0}x{1} at ({2},{3}) on monitor {4} (scale {5:N2})" -f ($r.Right - $r.Left), ($r.Bottom - $r.Top), $r.Left, $r.Top, $Monitor, $m.Scale
