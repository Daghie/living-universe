"use strict";

const { cloneValue } = require("../../common/clone");

function hashValue(value) {
  let state = Number(value) >>> 0;
  state = Math.imul(state ^ (state >>> 16), 0x45d9f3b);
  state = Math.imul(state ^ (state >>> 16), 0x45d9f3b);
  state ^= state >>> 16;
  return state >>> 0;
}

function hashText(value) {
  const normalized = String(value ?? "").trim();
  let state = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    state = hashValue(state + normalized.charCodeAt(index));
  }
  return state >>> 0;
}

function computeTemplateContentHash(template) {
  return hashText(JSON.stringify({
    contentPack: cloneValue(template?._contentPack || null),
    populationHints: cloneValue(template?.populationHints || null),
    environmentTemplates: cloneValue(template?.environmentTemplates || null),
    objectiveMetadata: cloneValue(template?.objectiveMetadata || null),
    siteSceneProfile: cloneValue(template?.siteSceneProfile || null),
  }));
}

module.exports = { hashValue, hashText, computeTemplateContentHash };
