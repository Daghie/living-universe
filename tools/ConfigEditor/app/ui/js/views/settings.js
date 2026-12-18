// Server settings: every option in the server's config schema, grouped,
// searchable, explained, with the right control for each type.

import { h, clear, fmt, equal, clone, highlight, debounce, replace } from "../dom.js";
import { icon } from "../icons.js";
import { api, store, ApiError } from "../api.js";
import { toast, confirm, showError, toggle, stepper, select, segmented, textInput, searchInput, empty, withBusy, modal } from "../ui.js";
import { restartServer, openFolder } from "../control.js";

const GROUPS = {
  Server: { icon: "server", text: "Ports, logging, networking and the services players connect to." },
  Gameplay: { icon: "sparkle", text: "Characters, skills, missions, structures, rewards and events." },
  World: { icon: "planet", text: "How the universe runs: cosmic sites, wormholes, abyssal space." },
  Mining: { icon: "pickaxe", text: "Belts, ice, gas, industry and the NPC mining fleets." },
  NPC: { icon: "skull", text: "Belt rats, CONCORD, Crimewatch and who shoots whom." },
  Economy: { icon: "coins", text: "The market service, HyperNet and the New Eden Store." },
};

export function createView({ setTitle, params }) {
  let root;
  let data = null;
  let values = {};
  let errors = {};
  let group = null;
  let query = "";
  let filter = "all";
  let showAdvanced = false;
  let advancedToggle = null;
  const cards = new Map();
  let listHost;
  let navHost;
  let dock;

  // ---- State helpers ----------------------------------------------------------------

  const entryByKey = (key) => data.entries.find((entry) => entry.key === key);
  const changedKeys = () => data.entries.filter((entry) => !equal(values[entry.key], entry.fileValue)).map((entry) => entry.key);
  const isDefault = (entry) => equal(values[entry.key], entry.defaultValue);

  function setValue(key, value) {
    values[key] = value;
    delete errors[key];
    refreshCard(key);
    refreshDock();
    refreshNav();
  }

  // ---- Controls ------------------------------------------------------------------------

  function numberStep(entry) {
    if (!entry.integer) {
      const magnitude = Math.abs(Number(entry.defaultValue) || 1);
      return magnitude >= 10 ? 1 : magnitude >= 1 ? 0.1 : 0.01;
    }
    return (current) => {
      const magnitude = Math.abs(current) || Math.abs(Number(entry.defaultValue)) || 1;
      if (magnitude >= 100000) return 10 ** (Math.floor(Math.log10(magnitude)) - 1);
      if (magnitude >= 1000) return 100;
      if (magnitude >= 100) return 10;
      return 1;
    };
  }

  const UNIT_LABEL = { ms: "ms", seconds: "sec", minutes: "min", hours: "hours", MB: "MB", m3: "m\u00b3", metres: "m" };

  // "= 2 hours", "= 25%": what a raw number means, shown under the control.
  function humanHint(entry, value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return "";
    const seconds = { ms: number / 1000, seconds: number, minutes: number * 60, hours: number * 3600 }[entry.unit];
    if (seconds !== undefined) {
      if (number === 0) return entry.unit === "ms" || entry.unit === "seconds" ? "= no delay" : "= 0";
      return `= ${duration(seconds)}`;
    }
    if (entry.unit === "fraction") return `= ${fmt(number * 100, 3)}%`;
    if (entry.unit === "metres" && number >= 1000) return `= ${fmt(number / 1000, 1)} km`;
    if (entry.unit === "MB" && number === 0) return "= no limit";
    return "";
  }

  function duration(seconds) {
    const units = [[86400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]];
    for (const [size, name] of units) {
      if (seconds >= size) {
        const amount = Math.round((seconds / size) * 10) / 10;
        return `${fmt(amount, 1)} ${name}${amount === 1 ? "" : "s"}`;
      }
    }
    return `${fmt(seconds * 1000)} ms`;
  }

  function control(entry) {
    const value = values[entry.key];
    switch (entry.control) {
      case "boolean":
        return toggle({ checked: Boolean(value), onchange: (on) => setValue(entry.key, on) });
      case "number": {
        const hint = h("div.control-hint", humanHint(entry, value));
        const input = stepper({
          value,
          min: entry.minValue ?? -Infinity,
          max: entry.maxValue ?? Infinity,
          integer: entry.integer,
          step: entry.unit === "fraction" ? 0.01 : numberStep(entry),
          unit: UNIT_LABEL[entry.unit] || "",
          onchange: (number) => {
            hint.textContent = humanHint(entry, number);
            setValue(entry.key, number);
          },
        });
        const wrap = h("div.number-control", input, hint);
        wrap.set = (number) => {
          input.set(number);
          hint.textContent = humanHint(entry, number);
        };
        return wrap;
      }
      case "select": {
        const options = entry.options.map((option) => ({ value: option.value, label: option.label }));
        if (options.length <= 4 && options.every((option) => String(option.label).length < 18)) {
          return segmented(options, value, (next) => setValue(entry.key, next));
        }
        return select({ options, value, onchange: (next) => setValue(entry.key, next) });
      }
      case "json": {
        const area = h("textarea.input.code.json-input", { spellcheck: false, rows: 8 });
        area.value = JSON.stringify(value, null, 2);
        const state = h("span.chip.ok", icon("check"), "Valid JSON");
        area.addEventListener("input", () => {
          try {
            const parsed = JSON.parse(area.value);
            area.classList.remove("invalid");
            replace(state, icon("check"), "Valid JSON");
            state.className = "chip ok";
            values[entry.key] = parsed;
            delete errors[entry.key];
            refreshDock();
            refreshNav();
            refreshMeta(entry.key);
          } catch (error) {
            area.classList.add("invalid");
            replace(state, icon("alert"), "Not valid JSON yet");
            state.className = "chip bad";
          }
        });
        const format = h("button.btn.sm.ghost", { type: "button" }, icon("code"), h("span", "Tidy"));
        format.addEventListener("click", () => {
          try {
            area.value = JSON.stringify(JSON.parse(area.value), null, 2);
          } catch (error) {
            toast("Can't tidy yet", "Fix the JSON first.", "warn");
          }
        });
        return h("div.json-control", area, h("div.row", state, h("div.grow"), format));
      }
      default:
        return textInput({ value: value ?? "", placeholder: entry.allowBlank ? "(blank)" : "", oninput: (text) => {
          values[entry.key] = text;
          delete errors[entry.key];
          refreshDock();
          refreshNav();
          refreshMeta(entry.key);
        } });
    }
  }

  function displayValue(value) {
    if (typeof value === "boolean") return value ? "On" : "Off";
    if (typeof value === "number") return fmt(value, Number.isInteger(value) ? 0 : 3);
    if (value === "") return "(blank)";
    if (value && typeof value === "object") return Array.isArray(value) ? `${value.length} item list` : "JSON object";
    return String(value);
  }

  // ---- Cards -----------------------------------------------------------------------------

  function card(entry) {
    const node = h("div.setting", { dataset: { key: entry.key } });
    cards.set(entry.key, node);
    fillCard(node, entry);
    return node;
  }

  function fillCard(node, entry) {
    const changed = !equal(values[entry.key], entry.fileValue);
    node.classList.toggle("changed", changed);
    node.classList.toggle("invalid", Boolean(errors[entry.key]));
    node.classList.toggle("wide", entry.control === "json");
    const description = (entry.description || []).join(" ");
    replace(node,
      h("div.setting-main",
        h("div.setting-title",
          h("h4", highlight(entry.label, query)),
          changed ? h("span.chip.accent.changed-chip", "Edited") : null),
        h("p.setting-desc", highlight(description, query)),
        errors[entry.key] ? h("div.setting-error", icon("alert"), h("span", errors[entry.key])) : null,
        h("div.setting-meta"),
        technicalDetails(entry)),
      h("div.setting-control", control(entry)));
    refreshMeta(entry.key);
  }

  // The schema's own notes, for people who want the precise behaviour.
  function technicalDetails(entry) {
    const body = h("div.tech-body",
      (entry.technical || []).length ? h("p", (entry.technical || []).join(" ")) : null,
      entry.validValues ? h("p", h("b", "Valid values: "), entry.validValues) : null,
      h("dl",
        h("div", h("dt", "File"), h("dd", `config/${entry.configFile}`)),
        h("div", h("dt", "Path"), h("dd", entry.configPath.join("."))),
        h("div", h("dt", "Setting"), h("dd", entry.key)),
        entry.envVar ? h("div", h("dt", "Environment"), h("dd", entry.envVar)) : null));
    const details = h("details.tech", h("summary", "Technical details"), body);
    return details;
  }

  function refreshMeta(key) {
    const node = cards.get(key);
    if (!node) return;
    const entry = entryByKey(key);
    const meta = node.querySelector(".setting-meta");
    if (!meta) return;
    const atDefault = isDefault(entry);
    replace(meta,
      h("span.meta-item", `Default: ${displayValue(entry.defaultValue)}${entry.unit && UNIT_LABEL[entry.unit] ? ` ${UNIT_LABEL[entry.unit]}` : ""}`),
      entry.advanced ? h("span.tag", "Advanced") : null,
      entry.source === "env"
        ? h("span.chip.warn", { "data-tip": `<b>${entry.envVar} is set</b><br>The server uses that environment variable instead of this file. Saving still updates the file, which takes effect once the variable is removed.` }, icon("lock"), `Overridden by ${entry.envVar}`)
        : null,
      atDefault ? null : h("button.btn.sm.ghost.reset", {
        type: "button",
        onclick: () => {
          setValue(key, clone(entry.defaultValue));
          toast("Reset to default", `${entry.label} is back to ${displayValue(entry.defaultValue)}.`, "info", 2600);
        },
      }, icon("undo"), h("span", "Use default")));
    node.classList.toggle("changed", !equal(values[key], entry.fileValue));
  }

  function refreshCard(key) {
    const node = cards.get(key);
    const entry = entryByKey(key);
    if (!node || !entry) return;
    if (entry.control === "boolean" || entry.control === "number" || entry.control === "select") {
      // Keep the live control (and its animation); just repaint the rest.
      const title = node.querySelector(".setting-title");
      const changed = !equal(values[key], entry.fileValue);
      node.classList.toggle("changed", changed);
      const chip = title.querySelector(".changed-chip");
      if (changed && !chip) title.append(h("span.chip.accent.changed-chip", "Edited"));
      if (!changed && chip) chip.remove();
      const error = node.querySelector(".setting-error");
      if (error && !errors[key]) error.remove();
      node.classList.toggle("invalid", Boolean(errors[key]));
      refreshMeta(key);
      const live = node.querySelector(".setting-control > *");
      if (live && live.set) live.set(values[key]);
      return;
    }
    fillCard(node, entry);
  }

  // ---- Lists ------------------------------------------------------------------------------

  function visibleEntries() {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    return data.entries.filter((entry) => {
      if (!query && entry.group !== group) return false;
      if (!query && !showAdvanced && entry.advanced && equal(values[entry.key], entry.fileValue)) return false;
      if (filter === "changed" && isDefault(entry) && equal(values[entry.key], entry.fileValue)) return false;
      if (filter === "env" && entry.source !== "env") return false;
      if (!tokens.length) return true;
      const hay = `${entry.label} ${entry.key} ${(entry.description || []).join(" ")} ${(entry.technical || []).join(" ")} ${entry.subGroup} ${entry.group}`.toLowerCase();
      return tokens.every((token) => hay.includes(token));
    });
  }

  function renderList() {
    cards.clear();
    clear(listHost);
    const entries = visibleEntries();
    if (!query) {
      const meta = GROUPS[group] || { icon: "settings", text: "" };
      const hidden = showAdvanced ? 0 : data.entries.filter((entry) => entry.group === group && entry.advanced).length;
      listHost.append(h("div.group-hero",
        h("div.group-glyph", icon(meta.icon)),
        h("div.grow", h("h2", group, h("span.count", String(entries.length))), h("p.muted", meta.text)),
        hidden ? h("button.btn.sm.ghost", { type: "button", onclick: () => setAdvanced(true) }, `Show ${hidden} advanced`) : null));
    } else {
      listHost.append(h("div.group-hero.compact",
        h("div.group-glyph", icon("search")),
        h("div", h("h2", `${entries.length} ${entries.length === 1 ? "match" : "matches"} for “${query}”`))));
    }
    if (!entries.length) {
      listHost.append(empty(filter === "changed" ? "check" : "search",
        filter === "changed" ? "Nothing changed here" : "No settings match",
        filter === "changed" ? "Every setting in this group is at its default value." : "Try a different word, or clear the search."));
      return;
    }
    let lastSection = null;
    let section = null;
    for (const entry of entries) {
      const sectionName = query ? `${entry.group} › ${entry.subGroup}` : entry.subGroup;
      if (sectionName !== lastSection) {
        section = h("div.setting-section.stagger");
        listHost.append(h("div.section-label", h("span", sectionName), h("i")), section);
        lastSection = sectionName;
      }
      section.append(card(entry));
    }
  }

  function setAdvanced(on) {
    showAdvanced = on;
    advancedToggle.set(on);
    renderNav();
    renderList();
  }

  function renderNav() {
    clear(navHost);
    for (const name of data.groupOrder) {
      const meta = GROUPS[name] || { icon: "settings" };
      const count = data.entries.filter((entry) => entry.group === name && (showAdvanced || !entry.advanced)).length;
      const button = h("button.group-tab", { type: "button", class: !query && group === name ? "on" : "", dataset: { group: name } },
        icon(meta.icon), h("span.grow", name), h("span.count", fmt(count)), h("i.dirty"));
      button.addEventListener("click", () => {
        group = name;
        query = "";
        searchBox.input.value = "";
        renderNav();
        renderList();
        listHost.scrollTop = 0;
      });
      navHost.append(button);
    }
    refreshNav();
  }

  function refreshNav() {
    const changed = new Set(changedKeys().map((key) => entryByKey(key).group));
    for (const button of navHost.querySelectorAll(".group-tab")) {
      button.classList.toggle("has-changes", changed.has(button.dataset.group));
    }
  }

  // ---- Save dock ---------------------------------------------------------------------------

  function refreshDock() {
    const keys = changedKeys();
    dock.classList.toggle("show", keys.length > 0);
    if (!keys.length) return;
    const names = keys.map((key) => entryByKey(key).label);
    replace(dock.querySelector(".count"), String(keys.length));
    replace(dock.querySelector(".what"),
      h("b", keys.length === 1 ? "1 unsaved change" : `${keys.length} unsaved changes`),
      h("span", names.slice(0, 4).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : "")));
  }

  async function save(button) {
    const keys = changedKeys();
    if (!keys.length) return;
    const payload = Object.fromEntries(keys.map((key) => [key, values[key]]));
    await withBusy(button, async () => {
      try {
        const result = await api.put("/api/settings", { values: payload });
        load(result);
        renderNav();
        renderList();
        refreshDock();
        if (result.restartRecommended) {
          offerRestart(keys.length);
        } else {
          toast("Settings saved", `${keys.length} ${keys.length === 1 ? "change takes" : "changes take"} effect the next time the server starts.`, "ok");
        }
      } catch (error) {
        if (error instanceof ApiError && /Invalid EveJS configuration/.test(error.message)) {
          showValidation(error.message);
        } else {
          showError(error, "Settings were not saved");
        }
      }
    });
  }

  function showValidation(message) {
    errors = {};
    const lines = message.split("\n").map((line) => line.replace(/^-\s*/, "").trim()).filter((line) => line && !/^Invalid EveJS/.test(line));
    const unmatched = [];
    for (const line of lines) {
      const key = (line.match(/^([A-Za-z0-9]+)\b/) || [])[1];
      if (key && entryByKey(key)) errors[key] = line;
      else unmatched.push(line);
    }
    const firstKey = Object.keys(errors)[0];
    if (firstKey) {
      const entry = entryByKey(firstKey);
      if (!query && entry.group !== group) group = entry.group;
      renderNav();
      renderList();
      focusKey(firstKey);
    }
    toast("Some values need fixing", `${lines.length} ${lines.length === 1 ? "problem" : "problems"} found. Nothing was saved.`, "bad", 6000);
    if (unmatched.length) showError({ message: unmatched.join("\n"), hint: "These settings conflict with each other:" }, "Settings were not saved");
  }

  function offerRestart(count) {
    const docker = store.status.mode === "docker";
    modal({
      title: "Saved. Restart to apply?",
      text: `${count} ${count === 1 ? "change is" : "changes are"} saved to your config files. The running server picks ${count === 1 ? "it" : "them"} up when it restarts.`,
      actions: docker
        ? [{ label: "Later", kind: "ghost" }, { label: "Restart now", kind: "primary", icon: "restart", run: () => { restartServer(); } }]
        : [{ label: "OK", kind: "primary" }],
      body: docker ? null : h("div.callout", icon("info"), h("div", h("b", "To restart a native server"), h("p", "Close the \"EvEJS Server\" window, then start it again from the Bridge."))),
    });
  }

  function focusKey(key) {
    const node = cards.get(key);
    if (!node) return;
    node.scrollIntoView({ behavior: "smooth", block: "center" });
    node.classList.remove("flash");
    void node.offsetWidth;
    node.classList.add("flash");
  }

  // ---- Lifecycle ----------------------------------------------------------------------------

  function load(snapshot) {
    data = snapshot;
    store.settings = snapshot;
    values = Object.fromEntries(snapshot.entries.map((entry) => [entry.key, clone(entry.fileValue)]));
    errors = {};
    if (!group || !snapshot.groupOrder.includes(group)) group = snapshot.groupOrder[0];
  }

  const searchBox = searchInput({
    placeholder: "Search all settings (try “port”, “skill”, “wormhole”)",
    oninput: debounce((text) => {
      query = text;
      renderNav();
      renderList();
    }, 120),
  });

  function applyParams(next) {
    if (!data || !next || !next.length) return;
    const wanted = data.groupOrder.find((name) => name.toLowerCase() === String(next[0]).toLowerCase());
    if (wanted) group = wanted;
    query = "";
    searchBox.input.value = "";
    renderNav();
    renderList();
    if (next[1]) setTimeout(() => focusKey(next[1]), 250);
  }

  return {
    scene: "settings",
    async mount(node) {
      root = node;
      setTitle("Server settings", "Configuration");
      listHost = h("div.settings-list");
      navHost = h("div.group-tabs");
      dock = h("div.dock",
        h("div.count", "0"),
        h("div.what"),
        h("button.btn.ghost", { onclick: () => { load(data); renderNav(); renderList(); refreshDock(); toast("Changes discarded", "", "info", 2000); } }, icon("undo"), h("span", "Discard")),
        h("button.btn.primary", { onclick: (event) => save(event.currentTarget) }, icon("save"), h("span", "Save changes")));
      const filterControl = segmented(
        [{ value: "all", label: "All" }, { value: "changed", label: "Changed" }, { value: "env", label: "From env" }],
        filter,
        (value) => { filter = value; renderList(); });
      advancedToggle = toggle({
        checked: showAdvanced,
        stateLabels: [],
        label: "Advanced",
        onchange: (on) => {
          showAdvanced = on;
          renderNav();
          renderList();
        },
      });
      advancedToggle.dataset.tip = "Show the technical settings most servers never need to touch.";
      root.append(
        h("div.settings-layout",
          h("aside.settings-side",
            h("div.panel.side-card",
              navHost,
              h("div.divider"),
              h("div.side-actions",
                h("button.btn.sm.ghost.block", { onclick: () => openFolder("config") }, icon("folder"), h("span", "Open config folder")),
                h("button.btn.sm.ghost.block", { onclick: reload }, icon("refresh"), h("span", "Reload from disk")),
                h("button.btn.sm.ghost.block.subtle-danger", { onclick: resetGroup }, icon("undo"), h("span", "Defaults for this group"))))),
          h("div.settings-main",
            h("div.settings-toolbar", h("div.grow", searchBox), filterControl, advancedToggle),
            listHost)),
        dock);
      listHost.append(h("div.skeleton", { style: { height: "120px", marginBottom: "14px" } }), h("div.skeleton", { style: { height: "300px" } }));
      try {
        load(await api.get("/api/settings"));
      } catch (error) {
        replace(listHost, empty("alert", "Settings could not be read", error.message));
        return;
      }
      renderNav();
      renderList();
      applyParams(params);
    },
    update: applyParams,
    isDirty: () => Boolean(data) && changedKeys().length > 0,
    async canLeave() {
      if (!data || !changedKeys().length) return true;
      return confirm({ title: "Leave without saving?", text: `You have ${changedKeys().length} unsaved setting ${changedKeys().length === 1 ? "change" : "changes"}. Leaving discards ${changedKeys().length === 1 ? "it" : "them"}.`, confirmLabel: "Discard and leave", danger: true });
    },
    unmount() {},
  };

  async function reload() {
    if (changedKeys().length && !(await confirm({ title: "Reload from disk?", text: "This throws away the changes you haven't saved.", confirmLabel: "Reload", danger: true }))) return;
    try {
      load(await api.get("/api/settings"));
      renderNav();
      renderList();
      refreshDock();
      toast("Reloaded", "Showing the values currently in your config files.", "ok", 2500);
    } catch (error) {
      showError(error);
    }
  }

  async function resetGroup() {
    const targets = data.entries.filter((entry) => entry.group === group && !isDefault(entry));
    if (!targets.length) {
      toast("Already at defaults", `Every ${group} setting uses its default value.`, "info");
      return;
    }
    if (!(await confirm({ title: `Reset ${group} to defaults?`, text: `${targets.length} ${targets.length === 1 ? "setting goes" : "settings go"} back to the built-in default. Nothing is written until you press Save.`, confirmLabel: "Reset group" }))) return;
    for (const entry of targets) values[entry.key] = clone(entry.defaultValue);
    renderList();
    refreshDock();
    refreshNav();
  }
}
