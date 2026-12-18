// ---- Price history (#531 M4, switch luMonitorMarketHistoryEnabled, default OFF) ----
// One item's daily history from the market, which keeps a single history for all regions together,
// so the chart says "all regions". Two small charts on one time axis -- average price (with the
// day's low-high range as a wash) above, volume below -- because price and volume have different
// scales and a chart never gets a second y-axis. One series each, so no legend: the titles name
// them. A crosshair tooltip reads every value at a day; the same values are in the table below.
//
// Shared by both Monitor pages, so it imports nothing. Colours are the page's own tokens: the line
// and bars wear --accent, text wears text tokens, grid lines are hairlines in --line.

const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const PERIODS = [30, 90, 365];
const WIDTH = 640;
const PRICE_HEIGHT = 150;
const VOLUME_HEIGHT = 56;
const GAP = 18;
const LEFT = 64;
const RIGHT = 8;
const TOP = 8;
const BOTTOM = 20;

function compact(value) {
  const number = Number(value) || 0;
  const abs = Math.abs(number);
  if (abs >= 1e9) return (number / 1e9).toFixed(abs >= 1e10 ? 0 : 1) + "B";
  if (abs >= 1e6) return (number / 1e6).toFixed(abs >= 1e7 ? 0 : 1) + "M";
  if (abs >= 1e4) return (number / 1e3).toFixed(0) + "K";
  if (abs >= 100) return Math.round(number).toLocaleString("en-US");
  return number.toFixed(2);
}

function isk(value) {
  return Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ISK";
}

// Three clean ticks from 0 (volume) or from a rounded floor (price).
function ticks(low, high) {
  if (!(high > low)) return [low];
  const span = high - low;
  const step = Math.pow(10, Math.floor(Math.log10(span / 2)));
  const nice = [1, 2, 5, 10].map((m) => m * step).find((candidate) => span / candidate <= 3) || step * 10;
  const first = Math.floor(low / nice) * nice;
  const list = [];
  for (let value = first; value <= high + nice / 2 && list.length < 5; value += nice) list.push(value);
  return list;
}

/** The last `days` of `rows` (oldest first), the window the chart and table show. */
export function windowRows(rows, days, todayISO) {
  const today = todayISO || (rows.length ? rows[rows.length - 1].day : "");
  if (!today) return [];
  const floor = new Date(Date.parse(today + "T00:00:00Z") - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return rows.filter((row) => row.day >= floor);
}

/** The SVG for one window of rows; geometry only, no hover (attachHover adds it). */
export function chartSvg(rows) {
  const plotWidth = WIDTH - LEFT - RIGHT;
  const x = (index) => LEFT + (rows.length <= 1 ? plotWidth / 2 : (index / (rows.length - 1)) * plotWidth);
  const priceLow = Math.min(...rows.map((row) => row.low || row.average));
  const priceHigh = Math.max(...rows.map((row) => row.high || row.average));
  const priceTicks = ticks(priceLow, priceHigh);
  const pMin = Math.min(priceTicks[0], priceLow);
  const pMax = Math.max(priceTicks[priceTicks.length - 1], priceHigh, pMin + 0.01);
  const py = (value) => TOP + PRICE_HEIGHT - ((value - pMin) / (pMax - pMin)) * PRICE_HEIGHT;
  const vMax = Math.max(1, ...rows.map((row) => row.volume));
  const volumeTicks = ticks(0, vMax);
  const vTop = TOP + PRICE_HEIGHT + GAP;
  const vTopValue = Math.max(vMax, volumeTicks[volumeTicks.length - 1]);
  const vy = (value) => vTop + VOLUME_HEIGHT - (value / vTopValue) * VOLUME_HEIGHT;
  const height = vTop + VOLUME_HEIGHT + BOTTOM;
  const grid = (y, label) => `<line x1="${LEFT}" x2="${WIDTH - RIGHT}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" class="pcgrid"/>` +
    `<text x="${LEFT - 6}" y="${(y + 4).toFixed(1)}" class="pcaxis" text-anchor="end">${esc(label)}</text>`;
  const band = rows.map((row, index) => `${x(index).toFixed(1)},${py(row.high || row.average).toFixed(1)}`).join(" ") + " " +
    rows.map((row, index) => [index, row]).reverse()
      .map(([index, row]) => `${x(index).toFixed(1)},${py(row.low || row.average).toFixed(1)}`).join(" ");
  const line = rows.map((row, index) => `${x(index).toFixed(1)},${py(row.average).toFixed(1)}`).join(" ");
  const slot = rows.length ? plotWidth / rows.length : plotWidth;
  const barWidth = Math.max(1, Math.min(24, slot - 2));
  const bars = rows.map((row, index) => {
    const top = vy(row.volume);
    const h = Math.max(0, vTop + VOLUME_HEIGHT - top);
    const r = Math.min(4, barWidth / 2, h);
    const left = x(index) - barWidth / 2;
    // A rounded data end and a square base.
    return h <= 0 ? "" : `<path class="pcbar" d="M${left.toFixed(1)},${(vTop + VOLUME_HEIGHT).toFixed(1)}V${(top + r).toFixed(1)}` +
      `Q${left.toFixed(1)},${top.toFixed(1)} ${(left + r).toFixed(1)},${top.toFixed(1)}H${(left + barWidth - r).toFixed(1)}` +
      `Q${(left + barWidth).toFixed(1)},${top.toFixed(1)} ${(left + barWidth).toFixed(1)},${(top + r).toFixed(1)}` +
      `V${(vTop + VOLUME_HEIGHT).toFixed(1)}Z"/>`;
  }).join("");
  const first = rows[0], last = rows[rows.length - 1];
  return `<svg class="pchart" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="Average price and volume per day">` +
    priceTicks.map((value) => grid(py(value), compact(value))).join("") +
    volumeTicks.map((value) => grid(vy(value), compact(value))).join("") +
    `<polygon class="pcband" points="${band}"/>` +
    `<polyline class="pcline" points="${line}"/>` +
    `<circle class="pcdot" cx="${x(rows.length - 1).toFixed(1)}" cy="${py(last.average).toFixed(1)}" r="4"/>` +
    bars +
    `<text x="${LEFT}" y="${height - 4}" class="pcaxis">${esc(first.day)}</text>` +
    `<text x="${WIDTH - RIGHT}" y="${height - 4}" class="pcaxis" text-anchor="end">${esc(last.day)}</text>` +
    `<line class="pccross" x1="0" x2="0" y1="${TOP}" y2="${vTop + VOLUME_HEIGHT}" visibility="hidden"/>` +
    `<rect class="pchit" x="${LEFT}" y="${TOP}" width="${plotWidth}" height="${vTop + VOLUME_HEIGHT - TOP}" fill="transparent"/>` +
    "</svg>";
}

/** The whole history block for one answer of api/player/market/history. "" while switched off for players. */
export function historyHtml(answer, { days = 90, debug = false } = {}) {
  if (!answer) return "";
  if (answer.off) return debug ? `<p class="notes">${esc(answer.reason)}</p>` : "";
  if (answer.online === false || answer.error) return `<p class="bad">${esc(answer.message || answer.error)}</p>`;
  if (answer.running !== true) return answer.needsPick ? "" : `<p class="bad">Price history unavailable: ${esc(answer.reason)}.</p>`;
  const rows = windowRows(answer.rows || [], days);
  const buttons = PERIODS.map((period) =>
    `<button type="button" data-pcdays="${period}"${period === days ? ' aria-pressed="true"' : ""}>${period} days</button>`).join(" ");
  const head = `<h4>Price history <span class="muted">all regions together</span></h4><div>${buttons}</div>`;
  if (!rows.length) return head + `<p class="notes">No trades in the last ${days} days.</p>`;
  const latest = rows[rows.length - 1];
  return head +
    `<p class="notes">Average price per day (line; the wash is the day's low to high) and volume traded (bars). ` +
    `Latest ${esc(latest.day)}: ${esc(isk(latest.average))}, ${latest.volume.toLocaleString("en-US")} traded.</p>` +
    `<div class="pcwrap">${chartSvg(rows)}<div class="pctip" hidden></div></div>` +
    "<details><summary>Table</summary><table class=\"rtable\"><thead><tr><th>Day</th><th class=\"num\">Average</th>" +
    "<th class=\"num\">Low</th><th class=\"num\">High</th><th class=\"num\">Volume</th><th class=\"num\">Orders</th></tr></thead><tbody>" +
    [...rows].reverse().map((row) => `<tr><td>${esc(row.day)}</td><td class="num">${esc(isk(row.average))}</td>` +
      `<td class="num">${esc(isk(row.low))}</td><td class="num">${esc(isk(row.high))}</td>` +
      `<td class="num">${row.volume.toLocaleString("en-US")}</td><td class="num">${row.orders.toLocaleString("en-US")}</td></tr>`).join("") +
    "</tbody></table></details>";
}

/** Crosshair + tooltip over a drawn chart. Values go in through textContent, never markup. */
export function attachHover(container, rows) {
  if (!container || typeof container.querySelector !== "function" || !rows.length) return;
  const svg = container.querySelector("svg.pchart");
  const hit = container.querySelector("rect.pchit");
  const cross = container.querySelector("line.pccross");
  const tip = container.querySelector(".pctip");
  if (!svg || !hit || !cross || !tip) return;
  const plotWidth = WIDTH - LEFT - RIGHT;
  const show = (event) => {
    const box = svg.getBoundingClientRect();
    const svgX = ((event.clientX - box.left) / Math.max(1, box.width)) * WIDTH;
    const index = Math.max(0, Math.min(rows.length - 1,
      Math.round(rows.length <= 1 ? 0 : ((svgX - LEFT) / plotWidth) * (rows.length - 1))));
    const row = rows[index];
    const x = LEFT + (rows.length <= 1 ? plotWidth / 2 : (index / (rows.length - 1)) * plotWidth);
    cross.setAttribute("x1", x.toFixed(1));
    cross.setAttribute("x2", x.toFixed(1));
    cross.setAttribute("visibility", "visible");
    tip.textContent = "";
    for (const [value, label] of [[row.day, ""], [isk(row.average), "average"], [`${isk(row.low)} - ${isk(row.high)}`, "low - high"],
      [row.volume.toLocaleString("en-US"), "traded"]]) {
      const line = document.createElement("div");
      const strong = document.createElement("b");
      strong.textContent = value;
      line.appendChild(strong);
      if (label) line.appendChild(document.createTextNode(" " + label));
      tip.appendChild(line);
    }
    tip.hidden = false;
    tip.style.left = Math.min(box.width - 180, Math.max(0, (x / WIDTH) * box.width + 12)) + "px";
  };
  const hide = () => { cross.setAttribute("visibility", "hidden"); tip.hidden = true; };
  hit.addEventListener("pointermove", show);
  hit.addEventListener("pointerleave", hide);
}
