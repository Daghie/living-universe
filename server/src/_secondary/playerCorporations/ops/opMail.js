"use strict";

// The mail a CEO gets when an op ends that nobody of the corp watched.
//
// When an op closes and its after-action report is written, the corp mails
// its CEO a short factual summary, from the corporation, automated: the same
// mail the planner sends for blockers and recruitment for applicants. It is
// sent only when the report says no real player of the corp was in space in
// the op's system when the op stopped working (report.watched, set by the op
// when it was recalled, cleared or wiped out), and never for an op nobody
// attended.
//
// Sent at most once per op, and never lost to a crash between the saved
// report and the mail. Stored per corp at /opMails/<corpID>/<opID>:
//   { atMs, state: "pending", report }  saved by `prepare` before the op's row
//                                       is removed: enough to build the mail
//   { atMs, state: "sending" }          saved immediately before the send
//   { atMs, state: "sent" }             the send returned
// `sendPending` (at start, and at each op close) sends every pending record.
// A record found "sending" after a restart is NOT sent again: the mail may
// have gone out, and at most once is the rule. Only a pending record holds a
// report and each ends as sent, sending or dropped, so they do not pile up;
// sent and sending records are dropped after 30 days.

const KEEP_MS = 30 * 24 * 3600 * 1000;

const OP_TYPE_LABELS = Object.freeze({ mining: "Mining op", fleet: "Fleet op", roam: "Roam" });

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function isk(value) {
  return `${Math.round(Number(value) || 0).toLocaleString("en-US")} ISK`;
}

function count(value, word) {
  const numeric = Math.trunc(Number(value) || 0);
  return `${numeric.toLocaleString("en-US")} ${word}${numeric === 1 ? "" : "s"}`;
}

// Mail text is HTML in the client: a name is data, not markup.
function escapeText(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function minutesOf(ms) {
  return Math.max(0, Math.round((Number(ms) || 0) / 60000));
}

function endedText(report) {
  return String(report.endWhy || "closed").replace(/^./, (letter) => letter.toLowerCase());
}

// { title, body } for a report: facts only.
function buildOpMail(report = {}) {
  const attendance = Array.isArray(report.attendance) ? report.attendance : [];
  const combat = report.combat || null;
  const target = report.target || null;
  const lines = [
    `Type: ${OP_TYPE_LABELS[report.type] || report.type}`,
    `System: ${escapeText(report.staging && report.staging.systemName || "")}`,
  ];
  if (target && target.name) lines.push(`Target: ${escapeText(target.name)}${target.cleared ? " (cleared)" : ""}`);
  if (report.route && Array.isArray(report.route.systems)) {
    lines.push(`Route: ${report.route.systems.map((system) => escapeText(system.name)).join(" > ")}`);
  }
  lines.push(
    `Duration: ${minutesOf(report.durationMs)} min`,
    `Attended: ${attendance.length}`,
    `Ended: ${escapeText(endedText(report))}`,
  );
  if (combat) {
    const payment = report.payment || {};
    lines.push(`Kills: ${(Number(combat.kills) || 0).toLocaleString("en-US")}`);
    lines.push(`Bounty: ${isk(combat.bounty)}`);
    lines.push(`Loot: ${isk(combat.loot)}`);
    if (payment.done) {
      lines.push(
        `Split: corp ${isk(payment.corpShare)}, attendees ${isk(payment.memberShares)}` +
          `${report.attendeeSharePercent !== null && report.attendeeSharePercent !== undefined ? ` (${report.attendeeSharePercent}% share)` : ""}`,
      );
    } else if (payment.note) {
      lines.push(`Payout: ${escapeText(payment.note)}`);
    }
  }
  if (report.type === "mining") {
    const ore = Array.isArray(report.ore) ? report.ore : [];
    lines.push(`Ore: ${ore.length
      ? ore.map((entry) => `${(Number(entry.quantity) || 0).toLocaleString("en-US")} ${escapeText(entry.name)}`).join(", ")
      : "none"}`);
    const where = report.deposit && report.deposit.delivered
      ? `into the corp hangar${report.deposit.stationName ? ` at ${escapeText(report.deposit.stationName)}` : ""}`
      : `not delivered (${escapeText(report.deposit && report.deposit.note || "no ore")})`;
    lines.push(`Ore delivery: ${where}`);
  }
  const losses = Array.isArray(report.losses) ? report.losses : [];
  if (losses.length === 0) {
    lines.push("Losses: none");
  } else {
    for (const loss of losses) {
      lines.push(`${escapeText(loss.name)} lost a ${escapeText(loss.shipName)}, SRP owed ${isk(loss.srpOwed)}`);
    }
    lines.push(`SRP owed in all: ${isk(report.srpOwed)}`);
  }
  if (Number(report.ammoShort) > 0) lines.push(`Ammo short: ${count(report.ammoShort, "load")} missing`);
  return { title: `Op finished: ${report.name}`, body: lines.join("<br>") };
}

function createOpMail(deps = {}) {
  const { getCorporationRecord } = deps;
  if (typeof getCorporationRecord !== "function") throw new TypeError("createOpMail requires getCorporationRecord");
  const sendMail = typeof deps.sendMail === "function" ? deps.sendMail : null;
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // Without a repo the records live in memory, for the run: key -> record.
  const memory = new Map();

  function warn(message) {
    if (log) log.warn(`[opMail] ${message}`);
  }

  function pathOf(corporationID, opID) {
    return `/opMails/${corporationID}/${encodeURIComponent(String(opID)).replace(/\./g, "%2E")}`;
  }

  // The saved record, null for none; undefined when it cannot be read
  // (cannot tell: do not risk a second mail).
  function recordOf(corporationID, opID) {
    if (!repo) return memory.get(`${corporationID}:${opID}`) || null;
    try {
      const result = repo.read(table, pathOf(corporationID, opID));
      return result && result.success && result.data ? result.data : null;
    } catch (error) {
      warn(`record unreadable op=${opID}: ${error.message}`);
      return undefined;
    }
  }

  // False when the record cannot be saved: an op that cannot be recorded is
  // not mailed. A null value removes the record.
  function saveRecord(corporationID, opID, value) {
    if (!repo) {
      if (value) memory.set(`${corporationID}:${opID}`, JSON.parse(JSON.stringify(value)));
      else memory.delete(`${corporationID}:${opID}`);
      return true;
    }
    try {
      const result = value ? repo.write(table, pathOf(corporationID, opID), value) : repo.remove(table, pathOf(corporationID, opID));
      return !(result && result.success === false);
    } catch (error) {
      warn(`record not saved op=${opID}: ${error.message}`);
      return false;
    }
  }

  function ceoOf(corporationID) {
    try {
      const corporation = getCorporationRecord(corporationID);
      return toPositiveInt(corporation && corporation.ceoID, 0);
    } catch (_) {
      return 0;
    }
  }

  // Every saved record: [{ corporationID, opID, record }].
  function allRecords() {
    const found = [];
    if (!repo) {
      for (const [key, record] of memory) {
        const at = key.indexOf(":");
        found.push({ corporationID: toPositiveInt(key.slice(0, at), 0), opID: key.slice(at + 1), record });
      }
      return found;
    }
    let all = null;
    try {
      const result = repo.read(table, "/opMails");
      all = result && result.success && result.data && typeof result.data === "object" ? result.data : null;
    } catch (error) {
      warn(`records unreadable: ${error.message}`);
    }
    for (const [corpKey, saved] of Object.entries(all || {})) {
      for (const [encoded, record] of Object.entries(saved || {})) {
        let opID = encoded;
        try {
          opID = decodeURIComponent(encoded);
        } catch (_) {
          opID = encoded;
        }
        found.push({ corporationID: toPositiveInt(corpKey, 0), opID, record });
      }
    }
    return found;
  }

  // Whether a report is one to mail: { corporationID, opID } or { reason }.
  function eligible(report) {
    const corporationID = toPositiveInt(report.opID && String(report.opID).split("-")[0], 0);
    const opID = String(report.opID || "");
    if (!corporationID || !opID) return { reason: "no op" };
    if (!Array.isArray(report.attendance) || report.attendance.length === 0) return { reason: "nobody attended" };
    if (report.watched === true) return { reason: "watched" };
    if (!sendMail) return { reason: "no mail" };
    if (!ceoOf(corporationID)) return { reason: "no CEO" };
    return { corporationID, opID };
  }

  // Saves the pending record, before the op's row is removed. Returns
  // "pending", or the reason there is nothing to mail ("already mailed" when
  // the op already has a record).
  function prepare(report = {}) {
    const found = eligible(report);
    if (found.reason) return found.reason;
    const known = recordOf(found.corporationID, found.opID);
    if (known === undefined || known) return "already mailed";
    const pending = { atMs: now(), state: "pending", report: JSON.parse(JSON.stringify(report)) };
    return saveRecord(found.corporationID, found.opID, pending) ? "pending" : "not recorded";
  }

  // Sends one pending record: "sending" is saved first, then the mail goes.
  function deliver(corporationID, opID, record) {
    const ceoID = ceoOf(corporationID);
    if (!ceoID || !sendMail) {
      saveRecord(corporationID, opID, null);
      return "no CEO";
    }
    if (!saveRecord(corporationID, opID, { atMs: now(), state: "sending" })) return "not recorded";
    try {
      const { title, body } = buildOpMail(record.report || {});
      const sent = sendMail({ corporationID, ceoID, title, body });
      if (sent && sent.success === false) {
        warn(`CEO not mailed op=${opID}: ${sent.errorMsg}`);
        return "refused";
      }
    } catch (error) {
      warn(`CEO not mailed op=${opID}: ${error.message}`);
      return "failed";
    }
    saveRecord(corporationID, opID, { atMs: now(), state: "sent" });
    return "sent";
  }

  // Sends every record still pending (an op closed but its mail was not sent,
  // say after a crash) and drops old sent/sending records. Returns the number
  // sent.
  function sendPending() {
    let sentCount = 0;
    for (const { corporationID, opID, record } of allRecords()) {
      if (!record || !corporationID) continue;
      if (record.state === "pending") {
        if (deliver(corporationID, opID, record) === "sent") sentCount += 1;
      } else if (now() - (Number(record.atMs) || 0) > KEEP_MS) {
        saveRecord(corporationID, opID, null);
      }
    }
    return sentCount;
  }

  // The op's report is saved: mails the CEO (unless watched and so on), then
  // any other pending mail. Returns "sent", or the reason nothing was sent.
  function onReport(report = {}) {
    const found = eligible(report);
    let result = found.reason || "";
    if (!found.reason) {
      let known = recordOf(found.corporationID, found.opID);
      if (known === null) {
        const prepared = prepare(report);
        result = prepared;
        if (prepared === "pending") known = recordOf(found.corporationID, found.opID);
      } else {
        result = "already mailed";
      }
      if (known && known.state === "pending") result = deliver(found.corporationID, found.opID, known);
    }
    sendPending();
    return result;
  }

  return Object.freeze({ prepare, onReport, sendPending });
}

module.exports = { buildOpMail, createOpMail };
