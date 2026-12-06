# Strata's main window and its child windows (recursively): class, pid,
# visibility, iconic, styles, rect, parent.
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CW {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int v);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static string D(IntPtr h) {
    var c = new StringBuilder(64); GetClassName(h, c, 64);
    RECT r; GetWindowRect(h, out r); uint pid; GetWindowThreadProcessId(h, out pid);
    return String.Format("{0,-9} pid={1,-6} vis={2} icon={3} style={4:X8} parent={5,-9} rect=({6},{7} {8}x{9}) {10}", h, pid, IsWindowVisible(h) ? 1 : 0, IsIconic(h) ? 1 : 0, GetWindowLong(h, -16), GetParent(h), r.L, r.T, r.R - r.L, r.B - r.T, c);
  }
}
"@
[void][CW]::SetProcessDpiAwareness(2)
$main = [CW]::FindWindow("Tauri Window", "Strata")
"main: " + [CW]::D($main)
$kids = New-Object System.Collections.Generic.List[string]
[CW]::EnumChildWindows($main, { param($h, $l) $kids.Add("  " + [CW]::D($h)); $true }, [IntPtr]::Zero) | Out-Null
$kids
