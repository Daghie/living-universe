// ---- LU features (b26 #530) ----
// The outside-PR features' own settings: solo haulers and miners, fearless entry miners, ore
// anomaly miners, ore orders that stop at the ordered amount, and LU Corp's (Dynamic Corp) switches.
// Shared by the player Sandbox (api/player/features: the player subset) and the operator Sandbox's
// "LU features" drawer (api/features: every whitelisted key with where its value comes from), so it
// imports nothing (player mode serves only player*.js and the files it allows).
//
// Each row says when a change takes effect -- at once, at the next server start, or for a new world
// only -- because the server checked that against the code that reads the key. A save is one POST
// with the revision the page read, like the four Sandbox options; nothing polls.

const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function shown(setting, value) {
  if (setting.kind === "boolean") return value ? "On" : "Off";
  if (setting.kind === "choice") return String(value);
  return Number(value).toLocaleString("en-US") + (setting.unit ? " " + setting.unit : "");
}

function control(setting, prefix) {
  // LU Corp's keys are shown, not changed, here (coordinator 17 Nov); the reason is in the notes line.
  if (setting.readOnly) return '<span class="muted">Read-only</span>';
  const id = `${prefix}feat-${esc(setting.id)}`;
  const disabled = setting.locked ? " disabled" : "";
  if (setting.kind === "boolean") {
    return `<button type="button" data-feature="${esc(setting.id)}" data-value="${setting.value ? "false" : "true"}"${disabled}>` +
      `Turn ${setting.value ? "off" : "on"}</button>`;
  }
  if (setting.kind === "choice") {
    return (setting.choices || []).map((choice) =>
      `<button type="button" data-feature="${esc(setting.id)}" data-value="${esc(JSON.stringify(choice))}"` +
      `${choice === setting.value ? ' aria-pressed="true"' : ""}${disabled}>${esc(choice)}</button>`).join(" ");
  }
  const buttons = (setting.choices || []).map((choice) =>
    `<button type="button" data-feature="${esc(setting.id)}" data-value="${esc(JSON.stringify(choice))}"` +
    `${choice === setting.value ? ' aria-pressed="true"' : ""}${disabled}>${esc(shown(setting, choice))}</button>`).join(" ");
  // A size the server offers only as a pick (the AI pilot count): no free number box.
  if (setting.choicesOnly) return buttons;
  return buttons +
    ` <input id="${id}" size="6" inputmode="decimal" value="${esc(setting.value)}"${disabled}>` +
    ` <button type="button" data-feature-apply="${esc(setting.id)}"${disabled}>Set</button>`;
}

// One line per size with its memory, disk and warning text (the server's table, pilotCountChoices.js); red when too big for this machine.
function choiceInfoHtml(setting) {
  if (!Array.isArray(setting.choiceInfo) || !setting.choiceInfo.length) return "";
  return '<ul class="notes pilotchoices">' + setting.choiceInfo.map((row) =>
    `<li class="${row.level === "red" ? "bad" : ""}${row.value === setting.value ? " current" : ""}">${esc(row.text)}</li>`).join("") + "</ul>";
}

/** The list for one answer of api/player/features or api/features. */
export function featuresHtml(answer, { prefix = "p", debug = false, message = "" } = {}) {
  if (!answer) return '<p class="notes">Reading the LU feature settings...</p>';
  if (answer.online === false || answer.ok === false && !Array.isArray(answer.settings)) {
    return `<p class="bad">${esc(answer.message || answer.error || "The server is not running.")}</p>`;
  }
  const groups = new Map();
  for (const setting of answer.settings || []) {
    if (!groups.has(setting.group)) groups.set(setting.group, []);
    groups.get(setting.group).push(setting);
  }
  // A row of size buttons (and a number box) is too wide for a column beside the text: it squeezed the
  // text to a word per line (owner 22 Nov). Such a row puts its controls under the label; an on/off
  // button or "Read-only" stays on the right.
  const stacked = (setting) => setting.kind !== "boolean" && !setting.readOnly;
  const rows = [...groups.entries()].map(([group, settings]) => `<h4>${esc(group)}</h4>` + settings.map((setting) =>
    `<div class="feature${setting.locked ? " locked" : ""}${stacked(setting) ? " stacked" : ""}"><div class="fhead"><b>${esc(setting.label)}</b>: ` +
    `<span class="value">${esc(shown(setting, setting.value))}</span> ` +
    `<span class="applies ${esc(setting.applies)}">${esc(setting.appliesText)}</span></div>` +
    `<div class="notes">${esc(setting.note)}${setting.allowed ? " Allowed: " + esc(setting.allowed) + "." : ""}` +
    (setting.locked ? ` <span class="bad">${esc(setting.lockedReason || "Locked.")}</span>` : "") +
    (setting.lastResize ? `<div class="notes lastresize">Last resize: ${esc(setting.lastResize)}</div>` : "") +
    choiceInfoHtml(setting) +
    (debug && setting.configFile ? ` <span class="muted">${esc(setting.id)} in ${esc(setting.configFile)} (from ${esc(setting.source)})</span>` : "") +
    `</div><div class="fctl">${control(setting, prefix)}</div></div>`).join("")).join("");
  const without = (answer.withoutSetting || []).length
    ? `<p class="notes">No switch exists yet (feature owner) for: ${(answer.withoutSetting || []).map(esc).join(", ")}.</p>` : "";
  return (message ? `<p class="notes">${message}</p>` : "") + rows + without;
}

/** Reads a typed number box: a number, or null when it is not one. */
export function typedNumber(text) {
  const raw = String(text ?? "").trim();
  if (!raw || !/^-?\d+(\.\d+)?$/.test(raw)) return null;
  return Number(raw);
}

/**
 * Wires one features list into `node`. `apiBase` is api/player/features or api/features.
 * Returns { load } so the page can read it when the view opens.
 */
export function mountFeatureSettings({ node, apiBase, prefix = "p", debug = false }) {
  if (!node) return null;
  const state = { answer: null, message: "", saving: false };
  const draw = () => { node.innerHTML = featuresHtml(state.answer, { prefix, debug, message: state.message }); };
  async function load() {
    try {
      const response = await fetch(apiBase, { cache: "no-store" });
      state.answer = await response.json();
    } catch (error) {
      state.answer = { online: false, error: "Cannot reach the panel server: " + error.message + "." };
    }
    draw();
  }
  async function save(id, value) {
    if (state.saving || !state.answer) return;
    state.saving = true;
    try {
      const response = await fetch(apiBase, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: state.answer.revision, changes: { [id]: value } }) });
      const body = await response.json();
      if (Array.isArray(body.settings)) state.answer = body;
      const refused = (body.refused || []).map((entry) => `<span class="bad">${esc(entry.error)}</span>`);
      const applied = (body.applied || []).map((entry) => esc(entry.message));
      state.message = body.error === "REVISION_CONFLICT" ? `<span class="bad">${esc(body.message)}</span>`
        : [...applied, ...refused].join(" ") || (body.error ? `<span class="bad">${esc(body.error)}</span>` : "No change.");
    } catch (error) {
      state.message = `<span class="bad">Not saved: ${esc(error.message)}</span>`;
    }
    state.saving = false;
    draw();
  }
  node.addEventListener("click", (event) => {
    const target = event.target;
    const preset = target && target.closest ? target.closest("button[data-feature]") : null;
    if (preset) {
      let value;
      try { value = JSON.parse(preset.dataset.value); } catch (_error) { return; }
      save(preset.dataset.feature, value);
      return;
    }
    const apply = target && target.closest ? target.closest("button[data-feature-apply]") : null;
    if (!apply) return;
    const id = apply.dataset.featureApply;
    const box = document.getElementById(`${prefix}feat-${id}`);
    const value = typedNumber(box ? box.value : "");
    if (value === null) {
      state.message = '<span class="bad">Type a number first.</span>';
      draw();
      return;
    }
    save(id, value);
  });
  draw();
  return { load, save, state };
}
