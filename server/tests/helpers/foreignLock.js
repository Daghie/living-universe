"use strict";
// A SEPARATE PROCESS holds the SQLite write lock, like the WAL checkpointer: the persistence worker
// waits on it, and the game thread (blocked in Atomics.wait) cannot release it for the test.
// It lets go after `ms` (its own timer) or when release() is called.
const { spawn } = require("node:child_process");
async function foreignWriteLock(dbPath, ms) {
  const script = `const D=require(${JSON.stringify(require.resolve("better-sqlite3"))});const db=new D(${JSON.stringify(dbPath)});` +
    `db.pragma("busy_timeout=5000");db.exec("BEGIN IMMEDIATE");console.log("locked");const end=()=>{try{db.exec("ROLLBACK")}catch(e){}process.exit(0)};` +
    `setTimeout(end,${ms});process.stdin.on("data",end);`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("error", reject); });
  return { done: new Promise(resolve => child.once("exit", resolve)), release: () => { try { child.stdin.write("x"); } catch (e) { /* gone */ } } };
}
module.exports = { foreignWriteLock };
