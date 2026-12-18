"use strict";

// b31 token collision follow-up (coord 79743174 / 43ea718b, 23 Nov): on the 261123.4 owner boot the pirate-settle diagnostic stayed silent
// for a stalled mining deposit, so the throw comes from another path. The catch-all in the economy runtime's settlementFailed logs ONE
// line per deposit per boot: the deposit's own fields and the first stack frames of the error = the exact throw site, whatever the
// path. No behaviour change: the error is still thrown and recorded exactly as before.

const MAX_PLAN_CHARS = 300;
const FRAMES = 4;
const MAX_INPUT_CHARS = 300;
const clipText = (text, max) => { const t = String(text ?? "null"); return t.length > max ? `${t.slice(0, max - 3)}...` : t; };

const clip = (value, max) => {
  const text = JSON.stringify(value) ?? "null";
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
};
// "    at fn (/a/b/c/server/src/x/y.js:12:3)" -> "fn (x/y.js:12)": the path from the last 'src/' on, else the last two segments.
function shortFrame(line) {
  const text = String(line).trim().replace(/^at\s+/, "");
  const shortened = text.replace(/\(?(?:file:\/\/)?[^()\s]*?\/(?:server\/)?(src\/[^():\s]+|[^/():\s]+\/[^/():\s]+):(\d+):\d+\)?/, (_m, file, row) => `(${file}:${row})`);
  return shortened.replace(/\s+/g, " ");
}
function describeCollisionSite(deposit, error) {
  const frames = String(error && error.stack || "").split("\n").filter(line => /^\s*at\s/.test(line)).slice(0, FRAMES).map(shortFrame);
  const d = deposit || {};
  const detail = error && error.collisionDetail;
  // b31: which input differs = the stored row's status and both fingerprints [status, station, items, actor, ship, destination].
  const diff = detail ? ` stored=${clipText(detail.status, 40)} storedInputs=${clipText(detail.stored, MAX_INPUT_CHARS)} newInputs=${clipText(detail.next, MAX_INPUT_CHARS)}` : "";
  return `token collision deposit=${d.depositID} status=${d.status} corporationID=${d.corporationID} custodyMode=${d.custodyMode} ` +
    `creditRawOre=${d.creditRawOre} family=${d.resourceFamily} arrival=${d.arrivalStationID} destination=${d.destinationStationID} ` +
    `creditedTypeIDs=${Array.isArray(d.creditedTypeIDs) ? d.creditedTypeIDs.length : 0} plan=${clip(d.pirateOreSettlement, MAX_PLAN_CHARS)}${diff} ` +
    `at ${frames.join(" | ") || "(no stack)"}`;
}
const isTokenCollision = error => Boolean(error) && (error.message === "FACTION_TOKEN_COLLISION");

module.exports = { describeCollisionSite, isTokenCollision, shortFrame };
