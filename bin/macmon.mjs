#!/usr/bin/env node
import process from "node:process";
import {
  BOLD,
  DIM,
  FG,
  RESET,
  drawScreen,
  enterAltScreen,
  leaveAltScreen,
  padLeft,
  padRight,
  pctColor,
  renderBar,
  renderSparkline,
  tempColor,
  truncateAnsi,
  truncatePlain,
} from "../lib/ansi.mjs";
import {
  attachProcessPower,
  clamp,
  collectAllProcesses,
  collectMacmonSample,
  extractMetrics,
  formatGiB,
  formatProcPower,
  formatRate,
  formatRss,
  formatTemp,
  formatWatts,
  isMissingBinaryError,
  sortProcesses,
} from "../lib/metrics.mjs";

const args = new Set(process.argv.slice(2));
const ONCE = args.has("--once");
const JSON_OUT = args.has("--json");
const COMPACT_ARG = args.has("--compact");

const state = {
  sample: null,
  soc: null,
  history: { cpu: [], gpu: [], ram: [] },
  bin: "macmon",
  intervalMs: 2000,
  paused: false,
  busy: false,
  missing: false,
  unsupported: process.platform !== "darwin",
  error: null,
  procSort: "mem",
  allProcesses: [],
  processes: [],
  prevGpuNs: null,
  prevGpuAt: 0,
  lastGpuPct: null,
};

function pushHistory(list, val, limit = 24) {
  const next = list.length >= limit ? list.slice(list.length - limit + 1) : list.slice();
  next.push(clamp(0, 100, val));
  return next;
}

function applyProcessSnapshot(snapshot, maxRows = 30) {
  if (!snapshot) return;
  const { list, gpuNsMap, sampledAt } = snapshot;
  if (gpuNsMap && gpuNsMap.size > 0) {
    if (!state.prevGpuNs) {
      state.prevGpuNs = gpuNsMap;
      state.prevGpuAt = sampledAt;
    } else if (sampledAt - state.prevGpuAt >= 300) {
      const elapsedNs = (sampledAt - state.prevGpuAt) * 1e6;
      const gpuPctMap = new Map();
      for (const [pid, currNs] of gpuNsMap.entries()) {
        if (state.prevGpuNs.has(pid)) {
          const deltaNs = Math.max(0, currNs - state.prevGpuNs.get(pid));
          gpuPctMap.set(pid, clamp(0, 100, (deltaNs / elapsedNs) * 100));
        } else if (currNs <= elapsedNs * 2) {
          gpuPctMap.set(pid, clamp(0, 100, (currNs / elapsedNs) * 100));
        }
      }
      state.prevGpuNs = gpuNsMap;
      state.prevGpuAt = sampledAt;
      state.lastGpuPct = gpuPctMap;
    }
  } else {
    // ioreg failed or reports no GPU clients this round: the previous
    // percentages are stale. Drop them (rows render "–") and reset the delta
    // baseline so the next good round isn't averaged over the whole gap.
    state.lastGpuPct = null;
    state.prevGpuNs = null;
    state.prevGpuAt = null;
  }
  const enriched = list.map((p) => ({
    ...p,
    // Keep null for unknown per-process GPU (no delta sample for this PID
    // this round) so the row renders "–", not a false 0.0%.
    gpu: state.lastGpuPct ? (state.lastGpuPct.get(p.pid) ?? null) : null,
  }));
  state.allProcesses = attachProcessPower(enriched, state.sample, state.soc);
  state.processes = sortProcesses(state.allProcesses, state.procSort, maxRows);
}

async function refresh(fastInit = false, includeProcs = true) {
  if (state.unsupported || state.busy) return;
  state.busy = true;
  try {
    const procsPromise = includeProcs ? collectAllProcesses().catch(() => null) : null;
    const res = await collectMacmonSample({
      fastInit,
      needSoc: !state.soc,
      bin: state.bin,
    });
    state.bin = res.bin;
    state.sample = res.sample;
    if (res.sample.soc) state.soc = res.sample.soc;
    state.missing = false;
    state.error = null;

    const m = extractMetrics(res.sample);
    state.history.cpu = pushHistory(state.history.cpu, m.cpuPct, 24);
    state.history.gpu = pushHistory(state.history.gpu, m.gpuPct, 24);
    state.history.ram = pushHistory(state.history.ram, m.ramPct, 24);

    if (procsPromise) {
      applyProcessSnapshot(await procsPromise, 30);
    }
  } catch (err) {
    if (isMissingBinaryError(err)) {
      state.missing = true;
      state.error = "macmon is not installed (run: brew install macmon)";
    } else {
      state.missing = false;
      state.error = String(err?.message ?? err ?? "Failed to run macmon");
    }
  } finally {
    state.busy = false;
  }
}

function buildLines(cols, rows) {
  const compact = COMPACT_ARG || cols < 60 || rows < 13;
  const showDetails = !compact && cols >= 68 && rows >= 20;
  const m = extractMetrics(state.sample);
  const soc = state.soc ?? m?.s?.soc;
  const chipLabel = soc?.chip_name
    ? `${soc.chip_name}${soc.memory_gb ? ` · ${soc.memory_gb}GB` : ""}`
    : "Macmon";
  const statusTag = state.unsupported
    ? `${FG.red}unsupported${RESET}`
    : state.missing
      ? `${FG.red}missing${RESET}`
      : state.paused
        ? `${FG.yellow}paused${RESET}`
        : m
          ? `${FG.green}${formatWatts(m.sysW)}${RESET}`
          : `${DIM}starting…${RESET}`;

  const lines = [
    `${BOLD}${FG.brightWhite} ${chipLabel}${RESET}  ${statusTag}  ${DIM}(${state.intervalMs / 1000}s)${RESET}`,
    `${FG.gray}${"─".repeat(Math.max(1, cols))}${RESET}`,
  ];

  if (state.unsupported) {
    lines.push(` ${FG.red}Macmon requires Apple Silicon macOS.${RESET}`);
    return lines;
  }
  if (state.missing) {
    lines.push(` ${FG.yellow}macmon CLI is not installed.${RESET}`);
    if (process.arch !== "arm64") {
      lines.push(` ${DIM}Note: this Mac is not Apple Silicon — macmon's powermetrics-based${RESET}`);
      lines.push(` ${DIM}readings are Apple Silicon-only even where the CLI installs.${RESET}`);
    }
    lines.push(` Run: ${FG.cyan}brew install macmon${RESET}`);
    lines.push(` Press ${BOLD}r${RESET} to retry or ${BOLD}q${RESET} to quit.`);
    return lines;
  }
  if (!m) {
    lines.push(state.error ? ` ${FG.red}${state.error}${RESET}` : ` ${DIM}Collecting macmon sample…${RESET}`);
    return lines;
  }

  const sparkCount = compact ? 10 : 18;
  const barWidth = clamp(10, 40, cols - (compact ? 28 : 44));
  const cpuCol = pctColor(m.cpuPct, FG.blue);
  const gpuCol = pctColor(m.gpuPct, FG.magenta);
  const ramCol = pctColor(m.ramPct, FG.green);

  const cpuVal = `${Math.round(m.cpuPct)}%`;
  const gpuVal = `${Math.round(m.gpuPct)}%`;
  const ramVal = `${formatGiB(m.ramUsed)}/${formatGiB(m.ramTotal)} (${Math.round(m.ramPct)}%)`;

  lines.push(
    ` ${BOLD}CPU${RESET} ${renderSparkline(state.history.cpu, sparkCount, cpuCol)} ${renderBar(m.cpuPct, barWidth, cpuCol)} ${cpuCol}${padLeft(cpuVal, 5)}${RESET}`
  );
  if (showDetails) {
    const tiers = m.s.cpu_tiers ?? [];
    const tierText = tiers.length
      ? tiers.map((t) => `${t.label}${t.cores?.length ?? ""} ${Math.round((t.active_ratio ?? 0) * 100)}% @ ${t.freq_mhz}MHz`).join(" · ")
      : `E ${Math.round((m.s.ecpu_active_ratio ?? 0) * 100)}% @ ${m.s.ecpu_freq_mhz ?? "–"}MHz · P ${Math.round((m.s.pcpu_active_ratio ?? 0) * 100)}% @ ${m.s.pcpu_freq_mhz ?? "–"}MHz`;
    lines.push(`     ${DIM}${truncatePlain(tierText, cols - 6)}${RESET}`);
  }

  lines.push(
    ` ${BOLD}GPU${RESET} ${renderSparkline(state.history.gpu, sparkCount, gpuCol)} ${renderBar(m.gpuPct, barWidth, gpuCol)} ${gpuCol}${padLeft(gpuVal, 5)}${RESET}`
  );
  if (showDetails) {
    const gpuFreq = m.s.gpu_freq_mhz ?? m.s.gpu_usage?.[0] ?? "–";
    const gpuCores = soc?.gpu_cores ? `${soc.gpu_cores} cores · ` : "";
    lines.push(`     ${DIM}${gpuCores}${gpuFreq} MHz · ${formatWatts(m.s.gpu_power)}${RESET}`);
  }

  lines.push(
    ` ${BOLD}RAM${RESET} ${renderSparkline(state.history.ram, sparkCount, ramCol)} ${renderBar(m.ramPct, barWidth, ramCol)} ${ramCol}${ramVal}${RESET}`
  );
  if (showDetails) {
    const swapStr = m.swapTotal > 0 ? ` · Swap ${formatGiB(m.swapUsed)}/${formatGiB(m.swapTotal)}` : "";
    const pressStr = m.pressurePct !== null ? ` · Pressure ${m.pressurePct}%` : "";
    lines.push(`     ${DIM}RAM ${formatWatts(m.s.ram_power)}${swapStr}${pressStr}${RESET}`);
  }

  lines.push("");
  const tempStr = `${tempColor(m.cpuTemp)}${formatTemp(m.cpuTemp)}${RESET} / ${tempColor(m.gpuTemp)}${formatTemp(m.gpuTemp)}${RESET}`;
  lines.push(
    ` SoC ${FG.cyan}${formatWatts(m.chipW)}${RESET} · Sys ${FG.cyan}${formatWatts(m.sysW)}${RESET} · Temp ${tempStr}`
  );

  if (showDetails) {
    const disk = `${formatRate(m.s.disk_read)}/${formatRate(m.s.disk_write)}`;
    const net = `${formatRate(m.s.net_in)}/${formatRate(m.s.net_out)}`;
    const fans = Array.isArray(m.s.fans) && m.s.fans.length ? m.s.fans.map((f) => `${f.rpm}rpm`).join("/") : "–";
    const bat = typeof m.s.battery_percent === "number"
      ? `${m.s.battery_percent}%${m.s.battery_charging ? "⚡" : m.s.battery_plugged ? "(AC)" : ""}`
      : "–";
    lines.push(` ${DIM}Disk R/W ${disk} · Net ${net} · Fans ${fans} · Bat ${bat}${RESET}`);
    lines.push("");
  }

  if (!compact) {
    if (!showDetails) lines.push("");

    const sortTabs = [
      ["cpu", "1:CPU"],
      ["gpu", "2:GPU"],
      ["pwr", "3:PWR"],
      ["mem", "4:MEM"],
    ]
      .map(([mode, lbl]) => (state.procSort === mode ? `${BOLD}${FG.cyan}[${lbl}]${RESET}` : `${DIM}${lbl}${RESET}`))
      .join(" ");
    lines.push(` ${BOLD}Processes${RESET}  ${sortTabs}`);

    const nameW = Math.max(12, cols - 38);
    lines.push(
      ` ${DIM}${padRight("PID", 7)} ${padRight("PROCESS", nameW)} ${padLeft("CPU%", 6)} ${padLeft("GPU%", 6)} ${padLeft("PWR", 6)} ${padLeft("MEM", 6)}${RESET}`
    );

    const maxProcRows = Math.max(1, rows - lines.length - 2);
    for (const p of state.processes.slice(0, maxProcRows)) {
      const gpuText = p.gpu === null ? "–" : `${p.gpu.toFixed(1)}%`;
      const pwrText = formatProcPower(p.powerW);
      lines.push(
        ` ${FG.gray}${padRight(String(p.pid), 7)}${RESET} ${padRight(truncatePlain(p.name, nameW), nameW)} ${padLeft(`${p.cpu.toFixed(1)}%`, 6)} ${padLeft(gpuText, 6)} ${padLeft(pwrText, 6)} ${FG.cyan}${padLeft(formatRss(p.memKb), 6)}${RESET}`
      );
    }
  }

  while (lines.length < rows - 2) lines.push("");
  lines.push(`${FG.gray}${"─".repeat(Math.max(1, cols))}${RESET}`);
  lines.push(
    ` ${DIM}[1-4] sort · [i] interval (${state.intervalMs / 1000}s) · [space] ${state.paused ? "resume" : "pause"} · [r] refresh · [q] quit${RESET}`
  );
  return lines;
}

if (ONCE) {
  await refresh(true, true);
  if (JSON_OUT) {
    console.log(JSON.stringify({ sample: state.sample, soc: state.soc, processes: state.processes, error: state.error }, null, 2));
  } else {
    const cols = process.stdout.columns || Number(process.env.COLUMNS) || 88;
    const rows = process.stdout.rows || Number(process.env.LINES) || 28;
    console.log(buildLines(cols, rows).slice(0, rows).map((l) => truncateAnsi(l, cols)).join("\n"));
  }
  process.exit(state.error && !state.sample ? 1 : 0);
}

let timer = null;
let lastFetchAt = 0;

function render() {
  const cols = process.stdout.columns || 88;
  const rows = process.stdout.rows || 28;
  drawScreen(buildLines(cols, rows), rows, cols);
}

function cleanupAndExit(code = 0) {
  if (timer) clearInterval(timer);
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch {}
  leaveAltScreen();
  process.exit(code);
}

process.on("SIGINT", () => cleanupAndExit(0));
process.on("SIGTERM", () => cleanupAndExit(0));
process.on("SIGHUP", () => cleanupAndExit(0));
process.on("SIGWINCH", render);
// Crash paths must not leak the terminal: raw mode + alt screen survive an
// unexpected throw or rejection otherwise, and the shell stays broken until
// `reset`. Report the error, then clean up and exit non-zero.
process.on("uncaughtException", (err) => {
  try { process.stderr.write(`\nmacmon: ${err?.stack ?? err}\n`); } catch {}
  cleanupAndExit(1);
});
process.on("unhandledRejection", (err) => {
  try { process.stderr.write(`\nmacmon: ${err?.stack ?? err}\n`); } catch {}
  cleanupAndExit(1);
});

enterAltScreen();
render();

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", async (chunk) => {
    const key = chunk.toLowerCase();
    if (chunk === "\x03" || chunk === "\x1b" || key === "q") {
      cleanupAndExit(0);
    } else if (key === "1" || key === "c") {
      state.procSort = "cpu";
      state.processes = sortProcesses(state.allProcesses, "cpu", 30);
      render();
    } else if (key === "2" || key === "g") {
      state.procSort = "gpu";
      state.processes = sortProcesses(state.allProcesses, "gpu", 30);
      render();
    } else if (key === "3" || key === "p") {
      state.procSort = "pwr";
      state.processes = sortProcesses(state.allProcesses, "pwr", 30);
      render();
    } else if (key === "4" || key === "m") {
      state.procSort = "mem";
      state.processes = sortProcesses(state.allProcesses, "mem", 30);
      render();
    } else if (key === "i") {
      state.intervalMs = state.intervalMs === 2000 ? 5000 : 2000;
      render();
    } else if (chunk === " ") {
      state.paused = !state.paused;
      render();
      if (!state.paused) {
        lastFetchAt = Date.now();
        await refresh(false, !COMPACT_ARG);
        render();
      }
    } else if (key === "r") {
      state.missing = false;
      state.bin = "macmon";
      lastFetchAt = Date.now();
      await refresh(true, !COMPACT_ARG);
      render();
    }
  });
}

process.stdout.on("resize", () => render());

await refresh(true, !COMPACT_ARG);
lastFetchAt = Date.now();
render();

timer = setInterval(async () => {
  if (state.paused || state.busy || state.missing || state.unsupported) return;
  if (Date.now() - lastFetchAt < state.intervalMs) return;
  lastFetchAt = Date.now();
  await refresh(false, !COMPACT_ARG);
  render();
}, 500);
