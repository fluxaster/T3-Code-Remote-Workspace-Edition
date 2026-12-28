import { spawn } from "node:child_process";

function run(command: string, args: string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      timeout,
    });
    let diagnostic = "";
    child.stderr?.on("data", (chunk) => {
      diagnostic = (diagnostic + String(chunk)).slice(0, 512);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          Object.assign(new Error(`${command} failed (${code ?? signal}) ${diagnostic.trim()}`), {
            code,
            signal,
          }),
        );
    });
  });
}

export function isWindowsProcessMissingError(err: unknown): boolean {
  const e = err as { code?: number | string; stderr?: string; stdout?: string; message?: string };
  if (e?.code === 128) return true;
  if (typeof e?.code !== "number") return false;
  const combined = `${e?.stderr ?? ""} ${e?.stdout ?? ""} ${e?.message ?? ""}`.toLowerCase();
  return (
    combined.includes("not found") ||
    combined.includes("no running instance") ||
    combined.includes("没有找到进程") ||
    combined.includes("找不到进程")
  );
}

// tasklist has no parent column. Use a paired snapshot of the Windows process
// counters when CIM is unavailable. Match by full instance path (including #n).
const processSnapshot = String.raw`
$ErrorActionPreference = 'Stop'
function Read-ParentCounters {
  # Wildcards expand separately. Reject a torn sample and repeat once if
  # a process started or stopped between the two expansions.
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    $before = (Get-Process).Id
    $parents = @{}
    $ids = @{}
    $creators = @{}
    $samples = (Get-Counter -Counter '\Process(*)\ID Process','\Process(*)\Creating Process ID' -ErrorAction SilentlyContinue -ErrorVariable failures).CounterSamples
    $vanished = 0
    foreach ($sample in $samples) {
      # PDH_CSTATUS_NO_INSTANCE: the instance exited during sampling.
      if ($sample.Status -eq 2147485649) { $vanished++; continue }
      if ($sample.Status -gt 1 -or $sample.Path -notmatch '^(.*)\\(ID Process|Creating Process ID)$') {
        throw 'Invalid process counter'
      }
      if ($Matches[2] -eq 'ID Process') { $ids[$Matches[1]] = [int]$sample.RawValue }
      else { $creators[$Matches[1]] = [int]$sample.RawValue }
    }
    foreach ($failure in $failures) {
      if (!$vanished -or $failure.FullyQualifiedErrorId -notlike 'CounterApiError,*') { throw $failure }
    }
    foreach ($key in $ids.Keys) {
      if ($null -ne $creators[$key]) { $parents[$ids[$key]] = $creators[$key] }
    }
    $missing = @($before | Where-Object { $_ -gt 0 -and $null -eq $parents[$_] })
    if (!$missing.Count -or !(Get-Process -Id $missing -ErrorAction SilentlyContinue)) { return $parents }
  }
  throw 'Incomplete process counters'
}
function Read-ProcessTree {
  $parents = @{}
  $created = @{}
  try {
    $rows = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate -ErrorAction Stop
    foreach ($row in $rows) {
      $parents[[int]$row.ProcessId] = [int]$row.ParentProcessId
      $created[[int]$row.ProcessId] = $row.CreationDate
    }
  } catch {
    $parents = Read-ParentCounters
    $created = @{}
  }
  if (!$parents[$PID]) { throw 'Incomplete process snapshot' }
  return @{ Parents = $parents; Created = $created }
}
`;

export async function confirmWindowsTreeGone(
  pid: number,
  timeout: number,
  _observedExit?: boolean,
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid)
    throw new Error("Invalid child PID");
  const script =
    processSnapshot +
    `
$tree = Read-ProcessTree
if ($null -ne $tree.Parents[${pid}]) { exit 11 }
if ($tree.Parents.Values -contains ${pid}) { exit 12 }
exit 0`;
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], timeout);
}

function creationTimeUtc(pid: number, identity: string): string {
  const match = /^win:(\d+):(\d+)$/.exec(identity);
  if (!match || Number(match[1]) !== pid) throw new Error("Invalid Windows process identity");
  // Preserve all seven fractional digits of the original Windows FILETIME.
  const ticks = BigInt(match[2]!) - 116444736000000000n;
  return new Date(Number(ticks / 10000n))
    .toISOString()
    .replace("Z", String(ticks % 10000n).padStart(4, "0") + "Z");
}

/** Windows can deny taskkill /T even for our own child. Keep the fallback tree-aware. */
export async function terminateWindowsTree(
  pid: number,
  timeout: number,
  expectedIdentity?: string,
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid)
    throw new Error("Invalid child PID");
  const expected =
    expectedIdentity === undefined ? undefined : creationTimeUtc(pid, expectedIdentity);
  const cutoff = new Date(Date.now() + 1).toISOString();
  try {
    await run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], timeout);
    return;
  } catch (error) {
    const { code } = error as { code?: number | string };
    if (code !== 5 && code !== 1 && code !== "EACCES") throw error;
  }

  // StartTime is exact even where CIM CreationDate is rounded to microseconds.
  // Validate the entire ancestry before stopping anything, then recheck each
  // instance immediately before Stop-Process. No non-core methods under CLM.
  const check = expected
    ? `$root.StartTime -ne [datetime]'${expected}'`
    : `$root.StartTime -ge [datetime]'${cutoff}'`;
  const script =
    processSnapshot +
    `
$root = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if (!$root) { exit 128 }
if (!$root.StartTime -or ${check}) { throw 'Process identity changed' }
$tree = Read-ProcessTree
if ($null -eq $tree.Parents[${pid}]) { throw 'Missing root in process snapshot' }
$starts = @{}
$starts[${pid}] = $root.StartTime
$order = @(${pid})
for ($index = 0; $index -lt $order.Count; $index++) {
  $parent = $order[$index]
  foreach ($id in $tree.Parents.Keys) {
    if ($tree.Parents[$id] -ne $parent) { continue }
    if ($id -eq $PID -or $id -eq ${process.pid} -or $starts[$id]) { throw 'Invalid process ancestry' }
    $child = Get-Process -Id $id -ErrorAction SilentlyContinue
    if (!$child) { throw 'Process tree changed during enumeration' }
    $stamp = $child.StartTime
    if (!$stamp -or $stamp -lt $starts[$parent]) { throw 'Child identity changed' }
    $creation = $tree.Created[$id]
    if ($creation -and ($stamp.Ticks - $creation.Ticks -notin -9..9)) { throw 'Recycled child PID' }
    $starts[$id] = $stamp
    $order += $id
  }
}
for ($index = $order.Count - 1; $index -ge 0; $index--) {
  $id = $order[$index]
  $current = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (!$current) { continue }
  try {
    if ($current.StartTime -ne $starts[$id]) { throw 'Recycled PID' }
    Stop-Process -InputObject $current -Force -ErrorAction Stop
  } catch {
    # A wrapper may exit of its own accord as its worker is stopped.
    if (Get-Process -Id $id -ErrorAction SilentlyContinue) { throw }
  }
}
foreach ($delay in 10,20,40,80,160,320) {
  if (!(Get-Process -Id $order -ErrorAction SilentlyContinue)) { exit 0 }
  Start-Sleep -Milliseconds $delay
}
if (Get-Process -Id $order -ErrorAction SilentlyContinue) { exit 12 }
exit 0`;
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], timeout);
}
