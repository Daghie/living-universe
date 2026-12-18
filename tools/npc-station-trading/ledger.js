"use strict";

// Disposable proof storage. This is never imported by the world server.
const path = require("node:path");
const Database = require(path.join(__dirname, "../../server/node_modules/better-sqlite3"));

function integer(value, name, positive = false) {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) throw new Error(`Invalid ${name}`);
  return value;
}

function openLedger(filename = ":memory:") {
  const db = new Database(filename);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (owner TEXT PRIMARY KEY, cash INTEGER NOT NULL CHECK(cash>=0));
    CREATE TABLE IF NOT EXISTS stock (owner TEXT, station TEXT, item TEXT, quantity INTEGER NOT NULL CHECK(quantity>=0), PRIMARY KEY(owner,station,item));
    CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, kind TEXT, owner TEXT, item TEXT, amount INTEGER);
  `);
  const read = id => { const row = db.prepare("SELECT body FROM records WHERE id=?").get(id); return row ? JSON.parse(row.body) : null; };
  const save = (id, value) => db.prepare("INSERT OR REPLACE INTO records VALUES (?,?)").run(id, JSON.stringify(value));
  const all = prefix => db.prepare("SELECT body FROM records WHERE substr(id,1,?)=? ORDER BY id").all(prefix.length, prefix).map(r => JSON.parse(r.body));
  const cash = owner => db.prepare("SELECT cash FROM accounts WHERE owner=?").get(String(owner))?.cash || 0;
  const stock = (owner, station, item) => db.prepare("SELECT quantity FROM stock WHERE owner=? AND station=? AND item=?").get(String(owner), String(station), item)?.quantity || 0;
  function money(owner, delta) {
    const balance = integer(cash(owner) + delta, "cash");
    db.prepare("INSERT OR REPLACE INTO accounts VALUES (?,?)").run(String(owner), balance);
  }
  function goods(owner, station, item, delta) {
    const quantity = integer(stock(owner, station, item) + delta, "stock");
    db.prepare("INSERT OR REPLACE INTO stock VALUES (?,?,?,?)").run(String(owner), String(station), item, quantity);
  }
  const atomic = fn => db.transaction(fn).immediate();
  function event(id, kind, owner, item, amount) {
    if (db.prepare("SELECT 1 FROM events WHERE id=?").get(id)) return false;
    integer(amount, "event amount");
    db.prepare("INSERT INTO events VALUES (?,?,?,?,?)").run(id, kind, String(owner), item, amount);
    return true;
  }
  function grant(id, owner, station, item, quantity) {
    return atomic(() => { if (event(id, "source", owner, item, quantity)) goods(owner, station, item, quantity); });
  }
  function income(id, owner, amount, cap) {
    integer(cap, "income cap");
    if (amount > cap) throw new Error("Income exceeds declared cap");
    return atomic(() => { if (event(id, "income", owner, "ISK", amount)) money(owner, amount); });
  }
  function consume(id, owner, station, item, quantity, kind = "consumption") {
    return atomic(() => { if (event(id, kind, owner, item, quantity)) goods(owner, station, item, -quantity); });
  }
  function produce(id, owner, station, recipe, runs) {
    integer(runs, "runs", true);
    return atomic(() => {
      if (read(id)) return;
      for (const [item, quantity] of Object.entries(recipe.inputs)) {
        goods(owner, station, item, -integer(quantity * runs, "input"));
        event(`${id}:input:${item}`, "production-input", owner, item, quantity * runs);
      }
      goods(owner, station, recipe.item, recipe.quantity * runs);
      event(`${id}:output`, "source", owner, recipe.item, recipe.quantity * runs);
      save(id, { done: true });
    });
  }
  function audit() {
    const held = {};
    const add = (item, quantity) => { held[item] = (held[item] || 0) + quantity; };
    for (const row of db.prepare("SELECT item,SUM(quantity) quantity FROM stock GROUP BY item").all()) add(row.item, row.quantity);
    let heldCash = db.prepare("SELECT COALESCE(SUM(cash),0) total FROM accounts").get().total;
    for (const order of all("order:")) {
      if (order.bid) heldCash += order.remaining * order.price;
      else add(order.item, order.remaining);
    }
    for (const trade of all("trade:")) if (trade.state === "prepared") {
      if (trade.bid) add(trade.item, trade.quantity);
      else heldCash += trade.quantity * trade.price;
    }
    for (const cargo of all("cargo:")) if (cargo.state === "transit") add(cargo.item, cargo.quantity);
    const expected = {};
    let expectedCash = 0;
    for (const row of db.prepare("SELECT kind,item,SUM(amount) amount FROM events GROUP BY kind,item").all()) {
      if (row.kind === "income") expectedCash += row.amount;
      else if (row.kind === "fee") expectedCash -= row.amount;
      else expected[row.item] = (expected[row.item] || 0) + (row.kind === "source" ? row.amount : -row.amount);
    }
    for (const item of new Set([...Object.keys(expected), ...Object.keys(held)])) {
      if ((expected[item] || 0) !== (held[item] || 0)) throw new Error(`Goods do not conserve: ${item}`);
    }
    if (heldCash !== expectedCash) throw new Error(`ISK does not conserve: ${heldCash} != ${expectedCash}`);
    return { goods: held, cash: heldCash, events: db.prepare("SELECT COUNT(*) n FROM events").get().n };
  }
  return { db, read, save, all, cash, stock, money, goods, atomic, event, grant, income, consume, produce, audit, close: () => db.close() };
}

module.exports = { openLedger, integer };
