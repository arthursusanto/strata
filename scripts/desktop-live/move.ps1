# Move (and optionally size) Strata's main window, without activating it.
# -W/-H 0 keep the size. Coordinates are physical pixels.
param([int]$X, [int]$Y, [int]$W = 0, [int]$H = 0)
Add-Type -Namespace MV -Name U -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
[DllImport("user32.dll")] public static extern int GetDpiForWindow(IntPtr h);
[DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int v);
'@
[void][MV.U]::SetProcessDpiAwareness(2)
$win = [MV.U]::FindWindow("Tauri Window", "Strata")
$flags = 0x0010 -bor 0x0004  # NOACTIVATE | NOZORDER
if ($W -eq 0) { $flags = $flags -bor 0x0001 }  # NOSIZE
[void][MV.U]::SetWindowPos($win, [IntPtr]::Zero, $X, $Y, $W, $H, $flags)
Start-Sleep -Milliseconds 600
"dpi " + [MV.U]::GetDpiForWindow($win)
