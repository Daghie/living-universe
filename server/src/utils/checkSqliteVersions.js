"use strict";

const { DatabaseSync } = require("node:sqlite");
const Database = require("better-sqlite3");

const minimum = [3, 54, 1];

function verify(label, db) {
  try {
    const { version } = db.prepare("SELECT sqlite_version() AS version").get();
    const parts = version.split(".").map(Number);
    const difference = minimum.map((part, index) => parts[index] - part)
      .find((part) => part !== 0) ?? 0;
    if (difference < 0) {
      throw new Error(`${label} uses SQLite ${version}; ${minimum.join(".")} or later is required`);
    }
    console.log(`${label}: SQLite ${version}`);
  } finally {
    db.close();
  }
}

verify("node:sqlite", new DatabaseSync(":memory:"));
verify("better-sqlite3", new Database(":memory:"));
