# Sample CPU, GPU engine utilization and dedicated GPU memory for the running
# Strata process tree (strata*.exe + its msedgewebview2 children) and, separately,
# for the Spotify tree Strata manages.
#
#   powershell -File scripts/perf/proc-sample.ps1 -Seconds 20 -Label "playing focused" [-Detail]
#
# Prints one row per group: mean CPU as a percentage of ONE logical core
# (the same unit as docs/PERFORMANCE_QA_2026-08-14.md), mean 3D-engine GPU
# utilization summed over the group's processes, and the last-sampled dedicated
# GPU memory in MB. -Detail adds a per-process CPU breakdown (renderer,
# gpu-process, main...). Counters are read once per second via Get-Counter, so
# the first second is warm-up and is discarded. Nothing is changed on the machine.

param(
  [int]$Seconds = 15,
  [string]$Label = "",
  [switch]$Detail
)

$ErrorActionPreference = "Stop"

function Get-Tree([string]$RootPattern, [string]$ChildPattern) {
  $all = Get-CimInstance Win32_Process
  $roots = @($all | Where-Object { $_.Name -imatch $RootPattern })
  $ids = New-Object System.Collections.Generic.HashSet[int]
  foreach ($r in $roots) { [void]$ids.Add([int]$r.ProcessId) }
  $grew = $true
  while ($grew) {
    $grew = $false
    foreach ($p in $all) {
      if ($p.Name -imatch $ChildPattern -and $ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
        [void]$ids.Add([int]$p.ProcessId)
        $grew = $true
      }
    }
  }
  return $ids
}

# Any strata*.exe counts as the root, so a renamed baseline build is measured too.
$strata = Get-Tree "^strata.*\.exe$" "^msedgewebview2\.exe$"
$spotify = Get-Tree "^Spotify\.exe$" "^Spotify\.exe$"
if ($strata.Count -eq 0) { throw "Strata is not running" }

# "Process V2" names instances name:pid; the classic "Process" set collapses
# every msedgewebview2 into one instance name on Windows 11.
$paths = @(
  "\Process V2(*)\% Processor Time",
  "\GPU Engine(*)\Utilization Percentage",
  "\GPU Process Memory(*)\Dedicated Usage"
)
# A process leaving mid-sample makes one sample "invalid"; keep the rest.
$samples = Get-Counter -Counter $paths -SampleInterval 1 -MaxSamples ($Seconds + 1) -ErrorAction SilentlyContinue
$samples = $samples | Select-Object -Skip 1

function Summarize($ids, $name) {
  $cpu = @(); $gpu = @(); $mem = 0
  $perProc = @{}
  foreach ($s in $samples) {
    $cpuSum = 0.0; $gpuSum = 0.0; $memSum = 0.0
    foreach ($c in $s.CounterSamples) {
      if ($c.Path -like "*\% processor time") {
        if ($c.InstanceName -match ":(\d+)$" -and $ids.Contains([int]$Matches[1])) {
          $cpuSum += $c.CookedValue
          $perProc[$c.InstanceName] += $c.CookedValue
        }
      } elseif ($c.Path -like "*\gpu engine(*") {
        if ($c.InstanceName -match "^pid_(\d+)_" -and $ids.Contains([int]$Matches[1]) -and $c.InstanceName -like "*engtype_3D") { $gpuSum += $c.CookedValue }
      } elseif ($c.Path -like "*\gpu process memory(*") {
        if ($c.InstanceName -match "^pid_(\d+)_" -and $ids.Contains([int]$Matches[1])) { $memSum += $c.CookedValue }
      }
    }
    $cpu += $cpuSum; $gpu += $gpuSum; $mem = $memSum
  }
  $cpuMean = ($cpu | Measure-Object -Average).Average
  $cpuMax = ($cpu | Measure-Object -Maximum).Maximum
  $gpuMean = ($gpu | Measure-Object -Average).Average
  "{0,-8} pids={1,-2} cpu_mean={2,6:N2}% cpu_max={3,6:N2}% gpu3d_mean={4,5:N2}% gpu_dedicated={5,7:N1} MB" -f $name, $ids.Count, $cpuMean, $cpuMax, $gpuMean, ($mem / 1MB)
  if ($Detail) {
    foreach ($k in ($perProc.Keys | Sort-Object { -$perProc[$_] })) {
      $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId = $($k -replace '^.*:','')").CommandLine
      $role = if ($cmd -match "--type=([a-z-]+)") { $Matches[1] } else { "main" }
      "         {0,-28} {1,-16} cpu_mean={2,6:N2}%" -f $k, $role, ($perProc[$k] / $samples.Count)
    }
  }
}

if ($Label) { "== $Label ($Seconds s, $(Get-Date -Format HH:mm:ss))" }
Summarize $strata "strata"
if ($spotify.Count -gt 0) { Summarize $spotify "spotify" }
