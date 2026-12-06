# Capture the running Strata window as it is composited — the embedded
# Spotify page's child webview included — without activating it.
#
#   powershell -File scripts/window-shot.ps1 -Out C:\path\shot.png
#
# CDP screenshots can't do this: every webview is its own target, so they
# only ever return one layer. PrintWindow with PW_RENDERFULLCONTENT (2) asks
# DWM for the whole window. The script is DPI-aware (SetProcessDpiAwareness):
# PowerShell is DPI-virtualised at 150%, and its window rects would otherwise
# disagree with the window's real size. Output is physical pixels.

param([Parameter(Mandatory = $true)][string]$Out)

$ErrorActionPreference = "Stop"
Add-Type -ReferencedAssemblies System.Drawing @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
public static class WindowShot {
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr dc, uint flags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static Bitmap Capture(IntPtr hWnd) {
    RECT r, f;
    GetWindowRect(hWnd, out r);
    // The window rect includes the invisible resize borders; the visible
    // window is DWM's extended frame (DWMWA_EXTENDED_FRAME_BOUNDS = 9).
    if (DwmGetWindowAttribute(hWnd, 9, out f, Marshal.SizeOf(typeof(RECT))) != 0) f = r;
    // 24bpp: GDI leaves alpha at 0, which a 32bpp ARGB PNG would keep.
    using (var full = new Bitmap(r.Right - r.Left, r.Bottom - r.Top, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(full)) {
        IntPtr dc = g.GetHdc();
        PrintWindow(hWnd, dc, 2);
        g.ReleaseHdc(dc);
      }
      var crop = new Rectangle(f.Left - r.Left, f.Top - r.Top, f.Right - f.Left, f.Bottom - f.Top);
      return full.Clone(crop, PixelFormat.Format24bppRgb);
    }
  }
}
"@
[void][WindowShot]::SetProcessDpiAwareness(2)
# Process.MainWindowHandle can point at the single-instance helper window, so
# find the Tauri window by class and title (as scripts/perf/place-window.ps1).
$hwnd = [WindowShot]::FindWindow("Tauri Window", "Strata")
if ($hwnd -eq [IntPtr]::Zero) { throw "Strata window not found" }
$bmp = [WindowShot]::Capture($hwnd)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
"{0}x{1} -> {2}" -f $bmp.Width, $bmp.Height, $Out
$bmp.Dispose()
