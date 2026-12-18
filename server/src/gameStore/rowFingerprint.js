"use strict";

// Fingerprint of one stored row's JSON text, used by the gameStore flush baseline.
//
// WHY: the flush baseline used to keep the full last-saved JSON text of every row (about 100 MB
// of heap for a played world: 60k rows, 98 M chars) only to answer one question per flush --
// "is this row's text the same as the last saved one?". A fingerprint answers the same question
// from ~50 bytes per row.
//
// The fingerprint is `<text length>:<SHA-1 of the text, base64url>`. Two different row texts
// compare equal only if they have the same length AND the same 160-bit SHA-1, which for texts
// that were never built to collide is about 2^-160 per pair. The comparison can err in one
// direction only on purpose: a changed row that looks changed is written (and a row re-saved
// with identical text is skipped), exactly as before. Nobody should ever compare two
// fingerprints for anything but equality.
const crypto = require("node:crypto");

function sha1Base64Url(text) {
  return crypto.hash("sha1", text, "base64url");
}

let hashText = sha1Base64Url;

function fingerprintRowText(text) {
  return `${text.length}:${hashText(text)}`;
}

// Tests only: swap the hash (for example for one that collides on purpose) to prove the length
// half of the fingerprint still catches a changed row. Pass nothing to restore SHA-1.
function setHashForTests(fn) {
  hashText = typeof fn === "function" ? fn : sha1Base64Url;
}

module.exports = { fingerprintRowText, setHashForTests };
