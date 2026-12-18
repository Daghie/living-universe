'use strict';

const fs = require('node:fs');

const L = require('./lib');
const { STAMP_RELATIVE_PATH: nativeStampPath, validateStamp } = require('../lu-update/stamp');
const STAMP_RELATIVE_PATH = nativeStampPath.replaceAll('\\', '/');

function readReleaseStamp(file, sourceCommit) {
  const bytes = fs.readFileSync(file);
  const stamp = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const problems = validateStamp(stamp);
  if (problems.length) throw new Error(file + ': ' + problems.join('; '));
  if (!Number.isSafeInteger(stamp.bundle) || stamp.bundle < 1) {
    throw new Error(file + ': a numbered release needs a positive bundle number');
  }
  if (stamp.commit !== sourceCommit) {
    throw new Error(file + ': commit does not match the full SHA of ' + sourceCommit);
  }
  const versionBytes = L.readBlob(sourceCommit, 'config/version.json');
  const { evejsVersion } = JSON.parse(versionBytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (stamp.evejsVersion !== evejsVersion) {
    throw new Error(file + ': EveJS version does not match config/version.json at ' + sourceCommit);
  }
  return bytes;
}

module.exports = { STAMP_RELATIVE_PATH, readReleaseStamp };
