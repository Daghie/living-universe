"use strict";

// The LU Corp window's Jobs tab (build plan step 7): the whole job board,
// grouped by purpose and paged, read with the GetJobBoard call. The window's
// GetCorp payload carries only the first lines (planningRuntime
// summarizeBoard), since it is near its size cap. Pure: same input, same output.
//
// describeJobBoard({ board, plans, typeName, memberName, awayName, status, offset, limit })
//   board: planningRuntime getBoard(corpID): { jobs, claimed }
//   plans: planningRuntime describe(corpID), for ship orders' members and hulls
//   status: "all" | "ready" | "waiting" | "taken"
// -> { counts: { all, ready, waiting, taken }, total, offset, limit,
//      groups: [{ key, title, lines: [line] }] }
//   line: { key, name, runs, status: "ready"|"waiting"|"taken", reason?, member?, station? }  (station: away from the HQ, via awayName, step 11c)
//   a ship line: { key, kind: "ship", name: "Venture + 3 modules", member, jobs, status, parts: [line] }
// A page holds `limit` lines; a ship line counts as one, with its parts.

const STATUSES = Object.freeze(["all", "ready", "waiting", "taken"]);
const PAGE_LIMIT = 15;
const MAX_LIMIT = 50;
const SCIENCE_LABELS = Object.freeze({ "research-me": "ME research", "research-te": "TE research", copy: "copying", invention: "invention" });

function toInt(value, fallback) {
  // Number(null) and Number("") are 0, which is a value, not "not given".
  if (value === null || value === undefined || value === "") return fallback;
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function goalOfNodeKey(nodeKey) {
  const text = String(nodeKey || "");
  const cut = text.indexOf("/");
  return cut >= 0 ? text.slice(0, cut) : text;
}

function groupOf(goalID, source, goalName) {
  const id = String(goalID || "");
  if (source === "ship" || id.startsWith("ship:")) return { key: "ships", title: "Ships for members", order: 0 };
  if (id === "ammo") return { key: "ammo", title: "Stockpile", order: 3 };
  if (id === "fuel") return { key: "fuel", title: "Fuel blocks", order: 4 };
  if (source === "stockpile" || id.startsWith("stock:")) return { key: "stock", title: "Spare hulls", order: 2 };
  return { key: `goal:${id}`, title: `Goal: ${goalName || id}`, order: 1 };
}

// Research, copying and invention (planningRuntime addCenterWork counts them as researching).
function isScienceKind(kind) {
  return Object.prototype.hasOwnProperty.call(SCIENCE_LABELS, kind);
}

function jobName(entry, typeName) {
  const name = entry.name || typeName(entry.typeID) || `type ${entry.typeID}`;
  const science = SCIENCE_LABELS[entry.kind];
  if (science) return `${name} blueprint, ${science}`;
  if (entry.kind === "sale") return `${name}, for sale`;
  return name;
}

// A ship order's line: hull plus how many other items the kit builds, its parts the jobs.
function shipLine(goalID, parts, order) {
  const hull = order && (order.typeName || order.name);
  const others = new Set(parts.filter((part) => !hull || part.name !== hull).map((part) => part.name));
  const name = hull ? `${hull}${others.size ? ` + ${others.size} module${others.size === 1 ? "" : "s"}` : ""}` : `Ship order ${goalID}`;
  const statuses = new Set(parts.map((part) => part.status));
  const status = statuses.has("ready") ? "ready" : statuses.has("taken") ? "taken" : "waiting";
  const line = { key: goalID, kind: "ship", name, jobs: parts.length, status, parts };
  if (order && order.memberName) line.member = order.memberName;
  return line;
}

function describeJobBoard({ board, plans = null, typeName = () => null, memberName = () => null, awayName = () => null, status = "all", offset = 0, limit = PAGE_LIMIT } = {}) {
  const wanted = STATUSES.includes(status) ? status : "all";
  const size = Math.max(1, Math.min(MAX_LIMIT, toInt(limit, PAGE_LIMIT)));
  const jobs = (board && board.jobs) || [];
  const claimed = (board && board.claimed) || [];
  const orders = new Map(((plans && plans.shipOrders) || []).map((order) => [String(order.goalID), order]));
  const goalNames = new Map();
  for (const job of jobs) if (!goalNames.has(String(job.goalID))) goalNames.set(String(job.goalID), { name: job.goalName, source: job.source });
  for (const goal of (plans && plans.goals) || []) if (!goalNames.has(String(goal.goalID))) goalNames.set(String(goal.goalID), { name: goal.name, source: "project" });

  // Every job once, in board order (ready before waiting), then claims under their goal.
  const lines = [];
  const ready = jobs.filter((job) => job.status === "ready");
  const waiting = jobs.filter((job) => job.status !== "ready");
  for (const job of [...ready, ...waiting]) {
    const line = { key: job.key, name: jobName(job, typeName), runs: job.runs, status: job.status === "ready" ? "ready" : "waiting" };
    if (job.reason && line.status !== "ready") line.reason = job.reason;
    const away = awayName(job.stationID);
    if (away) line.station = away;
    lines.push({ goalID: String(job.goalID), source: job.source, goalName: job.goalName, line });
  }
  for (const entry of claimed) {
    const goalID = goalOfNodeKey(entry.nodeKey);
    const known = goalNames.get(goalID);
    const line = { key: entry.key, name: jobName(entry, typeName), runs: entry.runs, status: "taken" };
    const who = memberName(entry.memberID);
    if (who) line.member = who;
    const away = awayName(entry.stationID);
    if (away) line.station = away;
    lines.push(known ? { goalID, source: known.source, goalName: known.name, line } : { goalID: "taken", taken: true, line });
  }

  const counts = { all: lines.length, ready: 0, waiting: 0, taken: 0 };
  for (const entry of lines) counts[entry.line.status] += 1;

  // Groups in order: ships, goals, spare hulls, stockpile, then Taken; ship jobs fold into one line per order.
  const groups = new Map();
  for (const entry of lines) {
    const group = entry.taken ? { key: "taken", title: "Taken", order: 4 } : groupOf(entry.goalID, entry.source, entry.goalName);
    if (!groups.has(group.key)) groups.set(group.key, { ...group, entries: [], ships: new Map() });
    const holder = groups.get(group.key);
    if (group.key === "ships") {
      if (!holder.ships.has(entry.goalID)) {
        holder.ships.set(entry.goalID, []);
        holder.entries.push({ ship: entry.goalID });
      }
      holder.ships.get(entry.goalID).push(entry.line);
    } else {
      holder.entries.push({ line: entry.line });
    }
  }
  const ordered = [...groups.values()].sort((a, b) => a.order - b.order);
  const flat = [];
  for (const group of ordered) {
    for (const entry of group.entries) {
      let line = entry.line;
      if (entry.ship) {
        const parts = group.ships.get(entry.ship).filter((part) => wanted === "all" || part.status === wanted);
        if (!parts.length) continue;
        line = shipLine(entry.ship, parts, orders.get(entry.ship));
      } else if (wanted !== "all" && line.status !== wanted) {
        continue;
      }
      flat.push({ group, line });
    }
  }
  const total = flat.length;
  const lastPage = total ? Math.floor((total - 1) / size) * size : 0;
  const start = Math.max(0, Math.min(Math.floor(Math.max(0, toInt(offset, 0)) / size) * size, lastPage));
  const page = flat.slice(start, start + size);
  const out = [];
  for (const { group, line } of page) {
    const last = out[out.length - 1];
    if (last && last.key === group.key) last.lines.push(line);
    else out.push({ key: group.key, title: group.title, lines: [line] });
  }
  return { counts, total, offset: start, limit: size, groups: out };
}

module.exports = { PAGE_LIMIT, STATUSES, describeJobBoard, goalOfNodeKey, isScienceKind, jobName };
