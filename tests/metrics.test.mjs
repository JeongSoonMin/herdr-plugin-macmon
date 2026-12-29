// Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  attachProcessPower,
  collectAllProcesses,
  collectMacmonSample,
  extractMetrics,
  formatGiB,
  formatRss,
  formatWatts,
  isMissingBinaryError,
  parseAllProcesses,
  parseIoregGpuTime,
  parseLastJsonLine,
  parseMemToKb,
  parseTopMem,
  sortProcesses,
} from "../lib/metrics.mjs";

test("parseMemToKb converts top memory units to KB", () => {
  assert.equal(parseMemToKb("66M"), 66 * 1024);
  assert.equal(parseMemToKb("1.5G"), 1572864);
  assert.equal(parseMemToKb("12K+"), 12);
  assert.equal(parseMemToKb("abc"), 0);
  assert.equal(parseMemToKb("-5M"), 0);
});

test("parseTopMem reads the pid/mem table and skips the preamble", () => {
  const out = ["Processes: 3 total", "PID MEM", "  123 66M", "  456 1.5G", "garbage"].join("\n");
  assert.deepEqual([...parseTopMem(out).entries()], [[123, 67584], [456, 1572864]]);
});

test("parseIoregGpuTime accumulates accumulatedGPUTime per pid", () => {
  const out = [
    '+-o IOGPU',
    '"IOUserClientCreator" = "pid 42"',
    '"AppUsage" = {"accumulatedGPUTime"=100,"other"=1}',
    '"AppUsage" = {"accumulatedGPUTime"=50}',
    '+-o Other',
    '"IOUserClientCreator" = "pid 7"',
    '"AppUsage" = {"accumulatedGPUTime"=9}',
  ].join("\n");
  assert.deepEqual([...parseIoregGpuTime(out).entries()], [[42, 150], [7, 9]]);
});

test("parseAllProcesses strips paths and skips helper processes", () => {
  const out = [
    "  1 0.1 1024 /usr/libexec/launchd",
    "  2 5.0 2048 /Applications/Safari.app/Contents/MacOS/Safari",
    "  3 1.0 100 ps",
    "  4 1.0 100 /bin/top",
  ].join("\n");
  assert.deepEqual(parseAllProcesses(out), [
    { pid: 1, cpu: 0.1, memKb: 1024, name: "launchd" },
    { pid: 2, cpu: 5.0, memKb: 2048, name: "Safari" },
  ]);
});

test("attachProcessPower shares SoC power by cpu/gpu share, null when no powers", () => {
  const list = [{ pid: 1, cpu: 50, gpu: null, memKb: 1 }, { pid: 2, cpu: 50, gpu: 0, memKb: 1 }];
  assert.deepEqual(attachProcessPower(list, {}, {}), [{ ...list[0], powerW: null }, { ...list[1], powerW: null }]);
  const powered = attachProcessPower(list, { cpu_power: 10, gpu_power: 0 }, { ecpu_cores: 1, pcpu_cores: 1 });
  assert.equal(powered[0].powerW, 5);
});

test("sortProcesses orders by mode with deterministic tie-breaks", () => {
  const list = [
    { pid: 2, cpu: 10, gpu: null, memKb: 100, powerW: 1 },
    { pid: 1, cpu: 10, gpu: 5, memKb: 200, powerW: 9 },
    { pid: 3, cpu: 1, gpu: 99, memKb: 50, powerW: 2 },
  ];
  assert.deepEqual(sortProcesses(list, "cpu").map((p) => p.pid), [1, 2, 3]);
  assert.deepEqual(sortProcesses(list, "gpu").map((p) => p.pid), [3, 1, 2]); // null gpu last
  assert.deepEqual(sortProcesses(list, "pwr").map((p) => p.pid), [1, 3, 2]);
  assert.deepEqual(sortProcesses(list, "mem", 1).map((p) => p.pid), [1]);
});

test("parseLastJsonLine skips partial trailing lines", () => {
  assert.deepEqual(parseLastJsonLine('{"a":1}\n{"b":2'), { a: 1 });
  assert.equal(parseLastJsonLine("not json"), null);
});

test("extractMetrics clamps percentages and reads nested fields", () => {
  const m = extractMetrics({
    cpu_active_ratio: 1.4, gpu_usage: [100, 0.5], memory: { ram_usage: 8, ram_total: 16, swap_usage: 1, swap_total: 2, pressure_percent: 42 },
    chip_power: 12.34, sys_power: 20, temp: { cpu_temp_avg: 71, gpu_temp_avg: 65 },
  });
  assert.equal(m.cpuPct, 100);
  assert.equal(m.gpuPct, 50);
  assert.equal(m.ramPct, 50);
  assert.equal(m.chipW, 12.34);
  assert.equal(m.pressurePct, 42);
  assert.equal(extractMetrics(null), null);
});

test("formatters", () => {
  assert.equal(formatGiB(1024 ** 3), "1.0G");
  assert.equal(formatWatts(3.26), "3.3W");
  assert.equal(formatRss(1536), "2M");
  assert.equal(formatGiB("x"), "–");
});

test("isMissingBinaryError matches ENOENT-style failures", () => {
  assert.equal(isMissingBinaryError(new Error("spawn macmon ENOENT")), true);
  assert.equal(isMissingBinaryError(new Error("macmon exited with 1")), false);
});

test("collectMacmonSample falls back to Homebrew prefixes when PATH lookup fails", async () => {
  const tried = [];
  const execFn = async (cmd) => {
    tried.push(cmd);
    if (cmd === "macmon") throw Object.assign(new Error("spawn macmon ENOENT"), { code: "ENOENT" });
    return { code: 0, stdout: '{"cpu_active_ratio":0.5}', stderr: "" };
  };
  const res = await collectMacmonSample({ execFn });
  assert.equal(res.bin, "/opt/homebrew/bin/macmon");
  assert.equal(res.sample.cpu_active_ratio, 0.5);
  assert.deepEqual(tried, ["macmon", "/opt/homebrew/bin/macmon"]);
});

test("collectAllProcesses combines ps/top/ioreg and tolerates missing top", async () => {
  const execFn = async (cmd) => {
    if (cmd === "ps") return { code: 0, stdout: "  1 2.0 1024 /usr/libexec/launchd\n", stderr: "" };
    if (cmd === "top") return { code: 1, stdout: "", stderr: "no" };
    if (cmd === "ioreg") return { code: 0, stdout: "", stderr: "" };
    throw new Error(`unexpected ${cmd}`);
  };
  const snap = await collectAllProcesses({ execFn });
  assert.equal(snap.list[0].name, "launchd");
  assert.equal(snap.gpuNsMap.size, 0);
});
