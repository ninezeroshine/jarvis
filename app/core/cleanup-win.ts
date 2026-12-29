// На Windows проверки по списку процессов мало: у оболочки может быть только cwd,
// у редактора — только файл. Держим объекты до решения ядра и удаляем по тем же
// дескрипторам. OPEN_REPARSE_POINT открывает саму ссылку. Никакого Remove-Item.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { cliEnv } from "./env.ts";

const script = String.raw`
$ErrorActionPreference = 'Stop'
[Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public class Sweep : IDisposable {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string p, uint access, uint share, IntPtr sa, int mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll")]
  static extern bool SetFileInformationByHandle(SafeFileHandle h, int kind, ref int value, int size);
  [DllImport("kernel32.dll")]
  static extern bool GetFileInformationByHandle(SafeFileHandle h, out Info i);
  [StructLayout(LayoutKind.Sequential, Pack=4)]
  struct Info {
    public FileAttributes attr;
    public long created, accessed, written;
    public uint volume, high, low, links, hiId, loId;
  }
  List<SafeFileHandle> files = new List<SafeFileHandle>(), links = new List<SafeFileHandle>();
  List<SafeFileHandle> kept = new List<SafeFileHandle>();
  public long savedBytes;
  public int saved;
  HashSet<string> expected;
  long cutoff, week;
  bool dry;
  string[] allowed;
  public long bytes;
  // Что делать с файлом временной папки: разобрать по имени, восстановимое, держать всё, производное целиком.
  const int Plain = 0, Restore = 1, Keep = 2, Product = 3;
  static readonly HashSet<string> products = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    ".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".bmp", ".tif", ".tiff", ".exr",
    ".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v",
    ".stl", ".3mf", ".obj", ".ply", ".glb", ".brep", ".gcode", ".bgcode" };
  static readonly HashSet<string> builds = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "dist", "build", ".next", ".turbo" };
  static bool Starts(string name, params string[] heads) {
    return Array.Exists(heads, x => name.StartsWith(x, StringComparison.OrdinalIgnoreCase));
  }
  static bool Personal(string name) {
    return Starts(name, ".env") || name.EndsWith(".pem", StringComparison.OrdinalIgnoreCase);
  }
  static int Kind(string p, string name, int mode) {
    string beside = Path.GetDirectoryName(p);
    // Одного имени мало: рядом должен остаться список, по которому зависимости ставятся заново.
    if (name == "node_modules" && Regular(Path.Combine(p, ".package-lock.json")) && Regular(Path.Combine(beside, "package-lock.json"))) return Restore;
    if (mode != Plain) return mode;
    if (File.Exists(Path.Combine(p, ".git")) || Directory.Exists(Path.Combine(p, ".git"))) return Keep;
    if (name == "node-compile-cache") return Restore;
    if (Starts(name, "venv", ".venv") && Regular(Path.Combine(p, "pyvenv.cfg")))
      return Array.Exists(new[] { "requirements.txt", "pyproject.toml", "uv.lock" }, x => Regular(Path.Combine(beside, x))) ? Restore : Product;
    if (Starts(name, "pytest-of-", "puppeteer_dev_", "playwright_", "playwright-artifacts-", "scoped_dir")) return Product;
    if (builds.Contains(name) && Regular(Path.Combine(beside, "package.json"))) return Product;
    return Plain;
  }
  public string Check(string root, long before, long derived, string[] tracked, string[] generated, bool preview) {
    week = derived;
    dry = preview;
    allowed = generated;
    cutoff = before;
    if (tracked.Length > 0) expected = new HashSet<string>(tracked, StringComparer.Ordinal);
    string why = Visit(root, "", 0, Plain);
    if (why == null && expected != null && expected.Count != 0) return "dirty";
    return why;
  }
  static bool Regular(string p) {
    return File.Exists(p) && (File.GetAttributes(p) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0;
  }
  string Visit(string p, string rel, int depth, int mode) {
    if (depth > 90 || files.Count + links.Count + kept.Count >= 300000) return "limit";
    // DELETE, без совместного доступа. Для каталога допускаем чтение списка при обходе.
    uint share = (File.GetAttributes(p) & FileAttributes.Directory) != 0 ? 1u : 0u;
    var h = CreateFile(p, dry ? 0x80u : 0x10080u, dry ? 7u : share, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (h.IsInvalid) return "busy";
    int slot = files.Count, previous = saved;
    files.Add(h);
    Info i;
    if (!GetFileInformationByHandle(h, out i)) return "unknown";
    bool dir = (i.attr & FileAttributes.Directory) != 0;
    bool link = (i.attr & FileAttributes.ReparsePoint) != 0;
    if (depth == 0 && (link || !dir)) return "unknown";
    if (i.created >= cutoff || i.written >= cutoff) return "recent";
    string name = Path.GetFileName(p);
    if (expected != null && name.Equals(".git", StringComparison.OrdinalIgnoreCase) && (depth != 1 || dir || link)) return "dirty";
    if (expected != null && (!dir || link)) {
      bool generated = Array.Exists(allowed, x => rel.StartsWith(x + "/", StringComparison.Ordinal) || (dir && rel == x));
      if (!generated && (link || !expected.Remove(rel))) return "dirty";
      // .pem и .env глубже лежат внутри пакетов (certifi есть почти в каждом .venv), своё кладут прямо в папку
      if (generated && Personal(name) && Array.Exists(allowed, x => rel == x + "/" + name)) return "dirty";
    }
    bool old = i.created < week && i.written < week;
    if (link && expected == null && (mode == Keep || (mode == Product && !old))) {
      saved++;
    } else if (link) {
      files.RemoveAt(files.Count - 1);
      links.Add(h);
    } else if (dir) {
      if (expected == null) mode = Kind(p, name, mode);
      foreach (string child in Directory.EnumerateFileSystemEntries(p)) {
        string leaf = Path.GetFileName(child);
        if (leaf.TrimEnd(' ', '.') != leaf) return "unknown";
        string why = Visit(child, rel == "" ? leaf : rel + "/" + leaf, depth + 1, mode);
        if (why != null) return why;
      }
    } else {
      long size = ((long)i.high << 32) + i.low;
      string holder = Path.GetFileName(Path.GetDirectoryName(p));
      bool gone = expected != null || (mode == Restore ? !(Personal(name) && holder == "node_modules")
        : mode == Product ? old
        : mode == Plain && (name.EndsWith(".tsbuildinfo", StringComparison.Ordinal) ||
          (name.EndsWith(".pyc", StringComparison.Ordinal) && holder == "__pycache__") ||
          (old && products.Contains(Path.GetExtension(name)))));
      if (!gone) {
        saved++;
        savedBytes += size;
      } else if (i.links == 1) bytes += size; // у жёсткой ссылки (uv, pnpm) данные остаются в общем кэше
    }
    // Уникальные файлы и все их родители остаются. Соседний кэш можно снять.
    if (saved != previous) {
      files.RemoveAt(slot);
      kept.Add(h);
    }
    return null;
  }
  static void Drop(List<SafeFileHandle> group) {
    int yes = 0x13; // удалить, сразу освободить имя, не смотреть на «только чтение»
    for (int n = group.Count - 1; n >= 0; --n) {
      if (!SetFileInformationByHandle(group[n], 21, ref yes, 4)) throw new IOException();
      group[n].Dispose();
    }
  }
  public void Remove() { if (dry) throw new IOException(); Drop(links); Drop(files); }
  public void Dispose() {
    foreach (var h in kept) h.Dispose();
    foreach (var h in links) h.Dispose();
    foreach (var h in files) h.Dispose();
  }
}
'@
function Inspect-Tree($line) {
$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
$root = $request.dir
# Список процессов живёт пять секунд: на сотне мелких папок он дороже самого обхода. Живое держат и дескрипторы.
if (-not $script:seen -or $script:seen.ElapsedMilliseconds -gt 5000) {
  $script:processes = @(Get-CimInstance Win32_Process -Property CommandLine,ExecutablePath)
  $script:seen = [Diagnostics.Stopwatch]::StartNew()
}
foreach ($p in $script:processes) {
  if (("$($p.CommandLine) $($p.ExecutablePath)").Replace('/','\').IndexOf($root,[StringComparison]::OrdinalIgnoreCase) -ge 0) {
    [Console]::WriteLine('busy')
    return
  }
}
$sweep = New-Object Sweep
$ticks = { param($ms) [DateTimeOffset]::FromUnixTimeMilliseconds($ms).UtcDateTime.ToFileTimeUtc() }
try {
  $why = $sweep.Check($root, (& $ticks $request.before), (& $ticks $request.derived), [string[]]$request.tracked, [string[]]$request.allowed, $request.dry)
  if ($why) { [Console]::WriteLine($why) }
  else {
    [Console]::WriteLine("ready $($sweep.bytes) $($sweep.saved) $($sweep.savedBytes)")
    if ([Console]::ReadLine() -eq 'remove') {
      $sweep.Remove()
      [Console]::WriteLine('done')
    } else { [Console]::WriteLine('kept') }
  }
} finally { $sweep.Dispose() }
}
while ($line = [Console]::ReadLine()) {
  try { Inspect-Tree $line } catch { [Console]::WriteLine('unknown') }
}
`;

/** before — моложе этого дерево не трогаем; derived — старше этого уходит производное (0 — рано). */
interface Tree { dir: string; before: number; derived: number; tracked: string[]; allowed: string[]; dry: boolean }
// Один малоприоритетный процесс на весь проход. Деревья никогда не открыты одновременно.
export function inspector() {
  const exe = path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const child = spawn(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, env: cliEnv(), timeout: 30 * 60_000, stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0));
  });
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async (): Promise<string> => (await lines.next()).value ?? "unknown";
  return {
    async check(tree: Tree, commit: () => Promise<boolean>) {
      child.stdin.write(Buffer.from(JSON.stringify(tree)).toString("base64") + "\n");
      const line = await read();
      if (!/^ready \d+ \d+ \d+$/.test(line)) return { state: line, bytes: 0, saved: 0, savedBytes: 0 };
      const [, bytes, saved, savedBytes] = line.split(" ");
      const remove = await commit().catch(() => false);
      child.stdin.write(remove ? "remove\n" : "skip\n");
      return { state: await read(), bytes: Number(bytes), saved: Number(saved), savedBytes: Number(savedBytes) };
    },
    close() {
      child.stdin.end();
      return closed;
    },
  };
}
