import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
// Homebrew installs under different prefixes by architecture: Apple Silicon
// uses /opt/homebrew, Intel Macs /usr/local. The PATH lookup failing does not
// say which prefix (if any) has the binary, so both get tried.
const FALLBACK_BINS = ["/opt/homebrew/bin/macmon", "/usr/local/bin/macmon"];

export const clamp = (min, max, value) => Math.min(max, Math.max(min, value));

export async function defaultExec(command, args = [], options = {}) {
  try {
    const res = await execFileAsync(command, args, {
      timeout: options.timeout ?? 5000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  } catch (err) {
    if (typeof err?.code === "number") {
      return { code: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
    }
    throw err;
  }
}

export function isMissingBinaryError(err) {
  const msg = String(err?.message ?? err ?? "");
  return /enoent|no such file|not found|cannot start|command not found|exit 127/i.test(msg);
}

export function formatGiB(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "–";
  return `${(bytes / (1024 ** 3)).toFixed(1)}G`;
}

export function formatWatts(w) {
  if (typeof w !== "number" || !Number.isFinite(w)) return "–";
  return `${w.toFixed(1)}W`;
}

export function formatRate(bytesPerSec) {
  if (typeof bytesPerSec !== "number" || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return "–";
  if (bytesPerSec >= 1024 ** 3) return `${(bytesPerSec / (1024 ** 3)).toFixed(1)}G/s`;
  if (bytesPerSec >= 1024 ** 2) return `${(bytesPerSec / (1024 ** 2)).toFixed(1)}M/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)}K/s`;
  return `${Math.round(bytesPerSec)}B/s`;
}

export function formatTemp(c) {
  if (typeof c !== "number" || !Number.isFinite(c)) return "–";
  return `${Math.round(c)}°C`;
}

export function formatRss(kb) {
  if (typeof kb !== "number" || !Number.isFinite(kb) || kb < 0) return "–";
  if (kb >= 1048576) return `${(kb / 1048576).toFixed(1)}G`;
  if (kb >= 1024) return `${Math.round(kb / 1024)}M`;
  return `${Math.round(kb)}K`;
}

export function formatProcPower(w) {
  if (typeof w !== "number" || !Number.isFinite(w)) return "–";
  return `${w.toFixed(1)}W`;
}

export function parseMemToKb(str) {
  if (!str) return 0;
  const m = /^([\d.]+)\s*([BKMGT])?[+-]?$/i.exec(String(str).trim());
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return 0;
  const unit = (m[2] ?? "B").toUpperCase();
  const mult = { B: 1 / 1024, K: 1, M: 1024, G: 1048576, T: 1073741824 }[unit] ?? 0;
  return Math.round(val * mult);
}

export function parseTopMem(stdout) {
  const map = new Map();
  if (!stdout) return map;
  let inTable = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!inTable) {
      if (/^\s*PID\s+MEM\b/.test(rawLine)) inTable = true;
      continue;
    }
    const m = /^\s*(\d+)\s+([^\s]+)/.exec(rawLine);
    if (!m) continue;
    const pid = Number(m[1]);
    const kb = parseMemToKb(m[2]);
    if (pid > 0 && kb > 0) map.set(pid, kb);
  }
  return map;
}

export function parseIoregGpuTime(stdout) {
  const map = new Map();
  if (!stdout) return map;
  let blockPid = null;
  let blockNs = 0;
  const flush = () => {
    if (blockPid !== null && blockNs > 0) {
      map.set(blockPid, (map.get(blockPid) ?? 0) + blockNs);
    }
    blockPid = null;
    blockNs = 0;
  };
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.includes("+-o ")) {
      flush();
      continue;
    }
    const pidMatch = /"IOUserClientCreator"\s*=\s*"pid\s+(\d+)/.exec(rawLine);
    if (pidMatch) {
      blockPid = Number(pidMatch[1]);
      continue;
    }
    if (rawLine.includes('"AppUsage"')) {
      const re = /"accumulatedGPUTime"\s*=\s*(\d+)/g;
      let m;
      while ((m = re.exec(rawLine)) !== null) {
        blockNs += Number(m[1]);
      }
    }
  }
  flush();
  return map;
}

export function parseAllProcesses(psStdout, topMemMap = null) {
  if (!psStdout) return [];
  const list = [];
  for (const rawLine of psStdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(rawLine);
    if (!m) continue;
    const fullName = m[4].trim();
    const baseName = fullName.split("/").pop() || fullName;
    if (!baseName || baseName === "ps" || baseName === "top" || baseName === "ioreg") continue;
    const pid = Number(m[1]);
    const cpu = Number(m[2]);
    const rssKb = Number(m[3]);
    const memKb = topMemMap?.get(pid) ?? rssKb;
    list.push({ pid, cpu, memKb, name: baseName });
  }
  return list;
}

export function attachProcessPower(list, sample, soc) {
  const cpuPower =
    typeof sample?.cpu_power === "number" && Number.isFinite(sample.cpu_power)
      ? Math.max(0, sample.cpu_power)
      : null;
  const gpuPower =
    typeof sample?.gpu_power === "number" && Number.isFinite(sample.gpu_power)
      ? Math.max(0, sample.gpu_power)
      : null;
  if (cpuPower === null && gpuPower === null) {
    return list.map((p) => ({ ...p, powerW: null }));
  }

  let totalProcCpu = 0;
  let totalProcGpu = 0;
  for (const p of list) {
    if (p.cpu > 0) totalProcCpu += p.cpu;
    if (p.gpu !== null && p.gpu > 0) totalProcGpu += p.gpu;
  }

  const tiers = Array.isArray(sample?.cpu_tiers) ? sample.cpu_tiers : [];
  const totalCores = tiers.length
    ? tiers.reduce((sum, t) => sum + (t.cores?.length ?? 0), 0)
    : (soc?.ecpu_cores ?? 0) + (soc?.pcpu_cores ?? 0);
  const chipCpuPctSum =
    (sample?.cpu_active_ratio ?? sample?.cpu_usage_pct ?? 0) * 100 * Math.max(1, totalCores || 1);
  const chipGpuPct = (sample?.gpu_active_ratio ?? sample?.gpu_usage?.[1] ?? 0) * 100;

  const cpuDenom = Math.max(totalProcCpu, chipCpuPctSum, 1);
  const gpuDenom = Math.max(totalProcGpu, chipGpuPct, 1);

  return list.map((p) => {
    const cW = cpuPower !== null && p.cpu > 0 ? cpuPower * (p.cpu / cpuDenom) : 0;
    const gW = gpuPower !== null && p.gpu !== null && p.gpu > 0 ? gpuPower * (p.gpu / gpuDenom) : 0;
    return { ...p, powerW: cW + gW };
  });
}

export function sortProcesses(list, sortMode = "mem", limit = 10) {
  const sorted = list.slice().sort((a, b) => {
    if (sortMode === "cpu") return b.cpu - a.cpu || b.memKb - a.memKb || a.pid - b.pid;
    if (sortMode === "gpu") return (b.gpu ?? -1) - (a.gpu ?? -1) || b.memKb - a.memKb || a.pid - b.pid;
    if (sortMode === "pwr") return (b.powerW ?? -1) - (a.powerW ?? -1) || b.memKb - a.memKb || a.pid - b.pid;
    return b.memKb - a.memKb || b.cpu - a.cpu || a.pid - b.pid;
  });
  return sorted.slice(0, limit);
}

export function parseLastJsonLine(stdout) {
  if (!stdout) return null;
  const lines = stdout.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Ignore partial lines.
    }
  }
  return null;
}

export async function collectMacmonSample({ fastInit = false, needSoc = true, bin = "macmon", execFn = defaultExec } = {}) {
  const args = ["pipe", "-s", "1", "-i", fastInit ? "500" : "1000"];
  if (needSoc) args.push("--soc-info");

  let activeBin = bin;
  let res;
  try {
    res = await execFn(activeBin, args, { timeout: 6000 });
  } catch (err) {
    if (activeBin === "macmon") {
      // PATH miss → try each known Homebrew prefix; the last error reports
      // when none of them could start either.
      let lastErr = err;
      for (const candidate of FALLBACK_BINS) {
        try {
          res = await execFn(candidate, args, { timeout: 6000 });
          activeBin = candidate;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (activeBin === "macmon") throw lastErr;
    } else {
      throw err;
    }
  }

  if (res.code !== 0) {
    const msg = (res.stderr || res.stdout || `exit ${res.code}`).trim();
    throw new Error(msg || `macmon exited with ${res.code}`);
  }

  const sample = parseLastJsonLine(res.stdout);
  if (!sample) throw new Error("No JSON sample from macmon");
  return { sample, bin: activeBin };
}

export async function collectAllProcesses({ execFn = defaultExec } = {}) {
  const [psRes, topRes, ioregRes] = await Promise.all([
    execFn("ps", ["-Aco", "pid=,%cpu=,rss=,comm="], { timeout: 3000 }).catch(() => null),
    execFn("top", ["-l", "1", "-stats", "pid,mem"], { timeout: 3000 }).catch(() => null),
    execFn("ioreg", ["-r", "-c", "IOGPU", "-l", "-w", "0"], { timeout: 3000 }).catch(() => null),
  ]);
  if (!psRes || psRes.code !== 0) return null;
  const topMemMap = topRes && topRes.code === 0 ? parseTopMem(topRes.stdout) : null;
  const gpuNsMap = ioregRes && ioregRes.code === 0 ? parseIoregGpuTime(ioregRes.stdout) : null;
  return {
    list: parseAllProcesses(psRes.stdout, topMemMap),
    gpuNsMap,
    sampledAt: Date.now(),
  };
}

export function extractMetrics(s) {
  if (!s) return null;
  const cpuPct = clamp(0, 100, (s.cpu_active_ratio ?? s.cpu_usage_pct ?? 0) * 100);
  const gpuPct = clamp(0, 100, (s.gpu_active_ratio ?? s.gpu_usage?.[1] ?? 0) * 100);
  const ramUsed = s.memory?.ram_usage ?? 0;
  const ramTotal = s.memory?.ram_total ?? 1;
  const ramPct = clamp(0, 100, (ramUsed / ramTotal) * 100);
  return {
    s,
    cpuPct,
    gpuPct,
    ramUsed,
    ramTotal,
    ramPct,
    swapUsed: s.memory?.swap_usage ?? 0,
    swapTotal: s.memory?.swap_total ?? 0,
    pressurePct: s.memory?.pressure_percent ?? null,
    chipW: s.chip_power ?? s.all_power ?? 0,
    sysW: s.sys_power ?? 0,
    cpuTemp: s.temp?.cpu_temp_avg ?? null,
    gpuTemp: s.temp?.gpu_temp_avg ?? null,
  };
}
