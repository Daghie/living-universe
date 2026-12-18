"use strict";

// Mission builder v1 (#565): the balance and count report of the combat catalog (printed by buildCombat.js).
// Per level: the stock median the band is taken from (owner Q1 = A, 70-130 % of hit points), the stock pay
// LU missions author, then per design and faction the site's NPCs, hit points (and % of the stock median),
// DPS and bounty. The build itself fails outside the band; this report is for reading.

function pad(value, width) {
  const textValue = String(value);
  return textValue.length >= width ? textValue : `${" ".repeat(width - textValue.length)}${textValue}`;
}

function formatReport(catalog) {
  const lines = [];
  const missions = catalog.missions || [];
  lines.push(`LU combat catalog: ${missions.length} missions, band ${catalog.band.min * 100}-${catalog.band.max * 100} % of the stock median EHP of the level`);
  for (const level of Object.keys(catalog.envelope).map(Number).sort((a, b) => a - b)) {
    const stock = catalog.envelope[level];
    const pay = catalog.pay[level] || {};
    lines.push("");
    lines.push(`Level ${level}: stock median over ${stock.templates} single-pirate missions: ${stock.npcs} NPCs, ` +
      `EHP ${Math.round(stock.ehp)}, DPS ${stock.dps}, bounty ${Math.round(stock.bounty)}`);
    const median = pay.stock || pay;
    lines.push(`  pay: ISK ${pay.isk}, bonus ${pay.bonusISK} (${pay.bonusMinutes} min), base LP ${pay.baseLP}; ` +
      `stock median of ${pay.missions} missions: ISK ${median.isk}, bonus ${median.bonusISK} (${median.bonusMinutes} min), base LP ${median.baseLP}`);
    lines.push(`  ${"design".padEnd(20)}${"faction".padEnd(11)}${pad("NPCs", 5)}${pad("EHP", 10)}${pad("%", 5)}${pad("DPS", 9)}${pad("bounty", 11)}`);
    for (const [siteKey, site] of Object.entries(catalog.sites || {})) {
      const [base, factionKey, siteLevel] = siteKey.split(":");
      if (Number(siteLevel) !== level) continue;
      const stats = site.stats;
      lines.push(`  ${base.padEnd(20)}${factionKey.padEnd(11)}${pad(stats.npcs, 5)}${pad(Math.round(stats.ehp), 10)}` +
        `${pad(Math.round(stats.ratio * 100), 5)}${pad(Math.round(stats.dps), 9)}${pad(Math.round(stats.bounty), 11)}`);
    }
  }
  const byJob = {};
  for (const row of missions) byJob[row.job] = (byJob[row.job] || 0) + 1;
  lines.push("");
  lines.push(`count: ${missions.length} (${Object.entries(byJob).map(([job, count]) => `${job} ${count}`).join(", ")})`);
  return `${lines.join("\n")}\n`;
}

module.exports = { formatReport };
