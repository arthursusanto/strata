# Close the dev Strata (its managed Spotify dies with it), copy the fresh
# debug build, relaunch it with CDP on 9222, and resume the music on its new
# client only if it was playing.
param([string]$D = $PSScriptRoot)
$Repo = (Resolve-Path "$PSScriptRoot\..\..").Path
$S = "$env:APPDATA\Spotify\spotify_cli.exe"
$was = (& $S now-playing 2>&1 | Select-Object -First 3) -join " | "
"before: $was"
Add-Type -Namespace RD -Name U -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
'@
$h = [RD.U]::FindWindow("Tauri Window", "Strata")
if ($h -ne [IntPtr]::Zero) { [void][RD.U]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) }
Get-Process -Name strata, strata-dev -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.WaitForExit(20000) }
Start-Sleep -Milliseconds 800
"strata left: " + @(Get-Process -Name strata, strata-dev -ErrorAction SilentlyContinue).Count + "; spotify left: " + @(Get-Process -Name Spotify -ErrorAction SilentlyContinue).Count
Copy-Item "$Repo\src-tauri\target\debug\strata.exe" "$D\strata-dev.exe" -Force
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
$p = Start-Process -FilePath "$D\strata-dev.exe" -WorkingDirectory "$Repo\src-tauri" -RedirectStandardError "$D\dev-stderr.log" -RedirectStandardOutput "$D\dev-stdout.log" -PassThru
Remove-Item Env:\WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
$port = $null
for ($i = 0; $i -lt 40 -and -not $port; $i++) {
  Start-Sleep -Milliseconds 500
  $cl = Get-CimInstance Win32_Process -Filter "Name='Spotify.exe'" | Where-Object { $_.CommandLine -match '--remote-debugging-port=(\d+)' } | Select-Object -First 1
  if ($cl -and $cl.CommandLine -match '--remote-debugging-port=(\d+)') { $port = $Matches[1] }
}
"dev strata $($p.Id); spotify debug port $port"
Set-Content -Path "$D\port.txt" -Value $port -Encoding ascii
if ($was -match "Status: Playing") {
  Start-Sleep -Seconds 4
  & $S resume | Out-Null
  Start-Sleep -Seconds 2
}
"after: " + ((& $S now-playing 2>&1 | Select-Object -First 3) -join " | ")
