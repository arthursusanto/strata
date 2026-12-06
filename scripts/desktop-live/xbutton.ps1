# Press and release a mouse side button (1 = back, 2 = forward) over the
# embedded Spotify page, as window messages posted to its render widget: no
# cursor movement, no focus change.
param([int]$Button = 1, [int]$X = 300, [int]$Y = 300)
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;
public static class XB {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static IntPtr Widget() {
    IntPtr main = FindWindow("Tauri Window", "Strata");
    uint strata; GetWindowThreadProcessId(main, out strata);
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(main, (h, l) => {
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (c.ToString() == "Chrome_RenderWidgetHostHWND" && pid != strata && found == IntPtr.Zero) {
        // Spotify's own widget: its process isn't Strata's nor WebView2's
        var p = System.Diagnostics.Process.GetProcessById((int)pid);
        if (p.ProcessName == "Spotify") found = h;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$w = [XB]::Widget()
if ($w -eq [IntPtr]::Zero) { "no Spotify widget in Strata's window"; exit 1 }
$lp = [IntPtr](($Y -shl 16) -bor $X)
$MK = @{ 1 = 0x20; 2 = 0x40 }[$Button]
[void][XB]::PostMessage($w, 0x0200, [IntPtr]0, $lp)                          # WM_MOUSEMOVE
[void][XB]::PostMessage($w, 0x020B, [IntPtr](($Button -shl 16) -bor $MK), $lp) # WM_XBUTTONDOWN
Start-Sleep -Milliseconds 60
[void][XB]::PostMessage($w, 0x020C, [IntPtr]($Button -shl 16), $lp)          # WM_XBUTTONUP
"posted to $w"
