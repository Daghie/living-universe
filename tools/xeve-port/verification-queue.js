"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

function status(root) {
  let active;
  try { active = read(path.join(root, "install.lock")); }
  catch { active = { state: "lock being updated" }; }
  const queue = path.join(root, "queue");
  const waiting = fs.existsSync(queue) ? fs.readdirSync(queue).filter(n => n.endsWith(".json"))
    .map(n => read(path.join(queue, n))).filter(Boolean).map(t => ({ ...t, alive: alive(t.pid) }))
    .sort((a, b) => a.requested.localeCompare(b.requested) || a.id.localeCompare(b.id)) : [];
  return { active, waiting };
}

function reportFor(root, id) {
  if (!/^run-[a-zA-Z0-9-]+$/.test(id)) throw new Error("--run-id must be the printed run ID");
  const report = read(path.join(root, id, "report.json"));
  if (!report) throw new Error(`No report yet for ${id}; use --status to inspect the queue`);
  return report;
}

// The install lock still protects shared caches and disposable cleanup. The
// queue only chooses who attempts it next; older runners remain compatible.
async function acquire(root, owner, { waitMs = 3600000, pollMs = 1000, onWait = () => {}, signal } = {}) {
  const queue = path.join(root, "queue");
  fs.mkdirSync(queue, { recursive: true });
  if (fs.lstatSync(queue).isSymbolicLink()) throw new Error("Verification queue must not be a link");
  const ticket = { ...owner, id: `run-${crypto.randomUUID()}`, pid: process.pid, requested: new Date().toISOString() };
  const ticketFile = path.join(queue, `${ticket.id}.json`);
  const pending = `${ticketFile}.tmp`;
  fs.writeFileSync(pending, JSON.stringify(ticket));
  fs.renameSync(pending, ticketFile);
  const lock = path.join(root, "install.lock");
  const started = Date.now();
  let lastNotice = -Infinity;
  try {
    for (;;) {
      if (signal?.aborted) throw new Error(`Verification ${ticket.id} cancelled while queued`);
      const state = status(root);
      const first = state.waiting.find(t => t.alive);
      if (first?.id === ticket.id) {
        let fd;
        try { fd = fs.openSync(lock, "wx"); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
        if (fd !== undefined) {
          let closed = false;
          const update = extra => {
            const data = { ...ticket, ...extra };
            fs.ftruncateSync(fd, 0);
            fs.writeSync(fd, JSON.stringify(data), 0, "utf8");
          };
          try { update({ state: "running", run: path.join(root, ticket.id) }); }
          catch (error) { fs.closeSync(fd); fs.unlinkSync(lock); throw error; }
          return {
            ticket, update,
            release() {
              if (closed) return;
              closed = true;
              fs.closeSync(fd);
              // Never unlink a replacement lock owned by another process.
              if (read(lock)?.id === ticket.id) fs.unlinkSync(lock);
            },
          };
        }
      }
      const elapsed = Date.now() - started;
      if (elapsed >= waitMs) throw new Error(`Verification ${ticket.id} timed out in queue; active owner: ${JSON.stringify(state.active)}. Use --status.`);
      if (elapsed - lastNotice >= 30000) { onWait({ ticket, ...state }); lastNotice = elapsed; }
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, Math.min(pollMs, waitMs - elapsed));
        signal?.addEventListener("abort", done, { once: true });
      });
    }
  } finally { fs.unlinkSync(ticketFile); }
}

module.exports = { acquire, status, reportFor };
