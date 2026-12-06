Add-Type -Namespace CD -Name U -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
'@
$h = [CD.U]::FindWindow("Tauri Window", "Strata")
if ($h -ne [IntPtr]::Zero) { [void][CD.U]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) }
Get-Process -Name strata, strata-dev -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.WaitForExit(20000) }
"closed; strata left: " + @(Get-Process -Name strata, strata-dev -ErrorAction SilentlyContinue).Count
