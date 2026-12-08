import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

type ProcEntry = {
  pid: number;
  state: string;
  ppid: number;
  pgid: number;
  start: string;
  marked: boolean;
};

function readDarwinProcTable(marker: string): Map<number, ProcEntry> {
  const helper = fileURLToPath(new URL("./processes-darwin", import.meta.url));
  const table = new Map<number, ProcEntry>();
  let output: string;
  try {
    output = execFileSync(helper, [marker], { encoding: "utf8" });
  } catch (error) {
    console.error("agy-codex-mcp: macOS process scan failed:", (error as Error).message);
    return table;
  }
  for (const line of output.trim().split("\n")) {
    const match = /^(\d+) (\d+) (\d+) (\d+\.\d+) ([01])$/u.exec(line);
    if (!match) continue;
    const [, pid, ppid, pgid, start, marked] = match;
    table.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start, marked: marked === "1", state: "" });
  }
  return table;
}

function readProcTable(marker: string): Map<number, ProcEntry> {
  if (process.platform === "darwin") return readDarwinProcTable(marker);
  const table = new Map<number, ProcEntry>();
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return table;
  }
  for (const name of entries) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const endComm = stat.lastIndexOf(")");
      if (endComm === -1) continue;
      const fields = stat.slice(endComm + 2).split(" ");
      const state = fields[0] ?? "";
      const ppid = Number(fields[1]);
      const pgid = Number(fields[2]);
      if (!Number.isFinite(ppid) || !Number.isFinite(pgid)) continue;
      const start = fields[19];
      if (!start) continue;
      let marked = false;
      try {
        marked = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(marker);
      } catch {
        /* Process exited or unreadable environ; ppid graph still catches descendants. */
      }
      table.set(pid, { pid, state, ppid, pgid, start, marked });
    } catch {
      /* Process exited while scanning. */
    }
  }
  return table;
}

function ancestorPids(table: Map<number, ProcEntry>, startPid: number): Set<number> {
  const ancestors = new Set<number>();
  let current: number | undefined = startPid;
  while (current && current > 1 && !ancestors.has(current)) {
    ancestors.add(current);
    current = table.get(current)?.ppid;
  }
  return ancestors;
}

function expandDescendants(table: Map<number, ProcEntry>, seeds: Iterable<number>, protectedPids: Set<number>): Set<number> {
  const children = new Map<number, number[]>();
  for (const entry of table.values()) {
    const list = children.get(entry.ppid) ?? [];
    list.push(entry.pid);
    children.set(entry.ppid, list);
  }
  const matched = new Set<number>();
  const queue: number[] = [];
  for (const seed of seeds) {
    if (seed > 1 && !protectedPids.has(seed) && !matched.has(seed)) {
      matched.add(seed);
      queue.push(seed);
    }
  }
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const child of children.get(pid) ?? []) {
      if (child > 1 && !protectedPids.has(child) && !matched.has(child)) {
        matched.add(child);
        queue.push(child);
      }
    }
  }
  return matched;
}

function signalMatches(
  table: Map<number, ProcEntry>,
  targets: Set<number>,
  protectedPgids: ReadonlySet<number | undefined>,
  signal: NodeJS.Signals,
): Set<number> {
  const signaled = new Set<number>();
  const pgids = new Set<number>();
  for (const pid of targets) {
    const entry = table.get(pid);
    if (!entry || entry.state === "Z") continue;
    if (process.platform !== "darwin" && entry.pgid > 1 && !protectedPgids.has(entry.pgid)) {
      pgids.add(entry.pgid);
    }
  }
  for (const pgid of pgids) {
    try { process.kill(-pgid, signal); } catch { /* Already exited. */ }
  }
  for (const pid of targets) {
    const entry = table.get(pid);
    if (!entry || entry.state === "Z") continue;
    try {
      process.kill(pid, signal);
      signaled.add(pid);
    } catch { /* Already exited or inaccessible. */ }
  }
  return signaled;
}

async function reapMatchingProcesses(
  marker: string,
  codexPid: number | undefined,
  includeCodexPid: boolean,
  graceMs: number,
): Promise<number> {
  const initialTable = readProcTable(marker);
  const codexStart = codexPid === undefined ? undefined : initialTable.get(codexPid)?.start;
  const tracked = new Map<number, string>();
  const reaped = new Set<number>();

  function scan(table: Map<number, ProcEntry>) {
    const protectedPids = ancestorPids(table, process.pid);
    const codex = codexPid === undefined ? undefined : table.get(codexPid);
    const sameCodex = codex && codex.start === codexStart;
    if (sameCodex && !includeCodexPid) protectedPids.add(codex.pid);
    const protectedPgids = new Set([...protectedPids].map((pid) => table.get(pid)?.pgid));
    const seeds = [...table.values()]
      .filter((entry) => entry.state !== "Z" && (entry.marked || tracked.get(entry.pid) === entry.start))
      .map((entry) => entry.pid);
    if (sameCodex && includeCodexPid) seeds.push(codex.pid);
    const targets = expandDescendants(table, seeds, protectedPids);
    for (const pid of targets) tracked.set(pid, table.get(pid)!.start);
    return { targets, protectedPgids };
  }

  const initial = scan(initialTable);
  if (initial.targets.size === 0) return 0;
  for (const pid of signalMatches(initialTable, initial.targets, initial.protectedPgids, "SIGTERM")) reaped.add(pid);

  const deadline = Date.now() + graceMs;
  let table = initialTable;
  let remaining = initial;
  do {
    await delay(Math.max(0, Math.min(100, deadline - Date.now())));
    table = readProcTable(marker);
    remaining = scan(table);
    if (remaining.targets.size === 0) return reaped.size;
  } while (Date.now() < deadline);

  for (const pid of signalMatches(table, remaining.targets, remaining.protectedPgids, "SIGKILL")) reaped.add(pid);
  return reaped.size;
}

export async function reapAgentProcesses(agentId: string, codexPid?: number, graceMs = 600): Promise<number> {
  return reapMatchingProcesses(`AGY_CODEX_AGENT_ID=${agentId}`, codexPid, false, graceMs);
}

export async function reapBridgeProcesses(codexPid?: number, graceMs = 600): Promise<number> {
  return reapMatchingProcesses(`AGY_CODEX_BRIDGE_PID=${process.pid}`, codexPid, true, graceMs);
}
