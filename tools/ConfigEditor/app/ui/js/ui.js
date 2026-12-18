// UI kit: toasts, modals, confirms, selects, steppers, switches, tabs,
// tooltips, task progress, artwork and number animation.

import { h, clear, fmt, initials, sleep, replace, append } from "./dom.js";
import { icon } from "./icons.js";
import { sound } from "./sound.js";
import { followTask } from "./api.js";

// ---- Toasts -----------------------------------------------------------------------

export function toast(title, message = "", tone = "info", ms = 4200) {
  const host = document.querySelector(".toasts");
  const node = h(`div.toast.${tone}`,
    h("div.grow", h("b", title), message ? h("p", message) : null),
    h("div.life", { style: { animationDuration: `${ms}ms` } }));
  host.append(node);
  if (tone === "ok") sound.play("success");
  if (tone === "bad") sound.play("error");
  const remove = () => {
    node.classList.add("leaving");
    setTimeout(() => node.remove(), 300);
  };
  const timer = setTimeout(remove, ms);
  node.addEventListener("click", () => {
    clearTimeout(timer);
    remove();
  });
}

// ---- Modals ------------------------------------------------------------------------

export function modal({ title, text, tone = "", size = "", body, actions = [], dismissible = true, onClose }) {
  const layer = h("div.modal-layer");
  const box = h(`div.modal${size ? `.${size}` : ""}`, { role: "dialog", "aria-modal": "true" });
  const foot = h("div.modal-foot");
  let closed = false;

  const close = (value) => {
    if (closed) return;
    closed = true;
    sound.play("close");
    layer.classList.add("closing");
    document.removeEventListener("keydown", onKey, true);
    setTimeout(() => layer.remove(), 230);
    if (onClose) onClose(value);
  };
  const onKey = (event) => {
    if (event.key === "Escape" && dismissible) {
      event.stopPropagation();
      close(null);
    }
  };

  append(box, [
    h(`div.modal-head${tone ? `.${tone}` : ""}`,
      h("div.grow", h("h2", title), text ? h("p", text) : null)),
    dismissible ? h("button.btn.ghost.icon.sm.close", { title: "Close", onclick: () => close(null) }, icon("x")) : null,
  ]);
  if (body) box.append(h("div.modal-body", body));
  for (const action of actions) {
    const button = h(`button.btn${action.kind ? `.${action.kind}` : ""}`,
      action.icon ? icon(action.icon) : null, h("span", action.label));
    button.addEventListener("click", async () => {
      if (action.run) {
        busy(button, true);
        try {
          const result = await action.run(button);
          if (result !== false) close(action.value ?? true);
        } finally {
          busy(button, false);
        }
      } else {
        close(action.value ?? null);
      }
    });
    foot.append(button);
  }
  if (actions.length) box.append(foot);
  layer.append(h("div.scrim", { onclick: () => dismissible && close(null) }), box);
  document.body.append(layer);
  document.addEventListener("keydown", onKey, true);
  sound.play("open");
  requestAnimationFrame(() => {
    const focusable = box.querySelector("[autofocus], input, textarea, .btn.primary");
    if (focusable) focusable.focus();
  });
  return { close, box, foot };
}

export function confirm({ title, text, confirmLabel = "Continue", cancelLabel = "Cancel", tone = "", danger = false }) {
  return new Promise((resolve) => {
    modal({
      title,
      text,
      tone: tone || (danger ? "bad" : ""),
      actions: [
        { label: cancelLabel, kind: "ghost", value: false },
        { label: confirmLabel, kind: danger ? "danger" : "primary", value: true },
      ],
      onClose: (value) => resolve(value === true),
    });
  });
}

// Shows what went wrong, what to do about it, and the raw detail to copy.
export function showError(error, title = "That didn't work") {
  sound.play("error");
  const message = String(error && error.message ? error.message : error);
  const hint = error && error.hint;
  modal({
    title,
    tone: "bad",
    text: hint || "Here is what the editor was told:",
    body: h("div.col",
      h("div.console.selectable", message),
      h("div.row",
        h("button.btn.sm.ghost", {
          onclick: (event) => {
            navigator.clipboard.writeText(message);
            event.currentTarget.lastChild.textContent = "Copied";
          },
        }, icon("copy"), h("span", "Copy details")))),
    actions: [{ label: "OK", kind: "primary" }],
  });
}

// ---- Busy buttons -----------------------------------------------------------------

// A busy button is disabled as well as styled: the style only stops the
// mouse, and Enter or Space on a focused button would send the action again.
function busy(button, on) {
  if (!button) return;
  if (on) {
    button.dataset.wasDisabled = button.disabled ? "1" : "";
    button.disabled = true;
    button.classList.add("busy");
    button.append(h("div.spinner"));
  } else {
    button.classList.remove("busy");
    button.disabled = button.dataset.wasDisabled === "1";
    delete button.dataset.wasDisabled;
    const spinner = button.querySelector(".spinner");
    if (spinner) spinner.remove();
  }
}

export async function withBusy(button, fn) {
  busy(button, true);
  try {
    return await fn();
  } finally {
    busy(button, false);
  }
}

// ---- Form controls ----------------------------------------------------------------

export function field(label, control, hint) {
  return h("div.field", h("label", label), control, hint ? h("div.hint", hint) : null);
}

export function textInput({ value = "", placeholder = "", oninput, onchange, type = "text", maxLength } = {}) {
  const input = h("input.input", { type, value: value ?? "", placeholder, spellcheck: false, maxLength });
  if (oninput) input.addEventListener("input", () => oninput(input.value, input));
  if (onchange) input.addEventListener("change", () => onchange(input.value, input));
  return input;
}

export function searchInput({ placeholder = "Search", oninput, value = "", autofocus = false } = {}) {
  const input = h("input.input", { type: "search", placeholder, value, spellcheck: false, autofocus });
  const clearButton = h("button.btn.ghost.icon.sm.clear", { title: "Clear", style: { display: value ? "" : "none" } }, icon("x"));
  const sync = () => {
    clearButton.style.display = input.value ? "" : "none";
    if (oninput) oninput(input.value.trim());
  };
  input.addEventListener("input", sync);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && input.value) {
      event.stopPropagation();
      input.value = "";
      sync();
    }
  });
  clearButton.addEventListener("click", () => {
    input.value = "";
    sync();
    input.focus();
  });
  const wrap = h("div.input-wrap", icon("search"), input, clearButton);
  wrap.input = input;
  return wrap;
}

// Numeric input with -/+ buttons. step can be a number or a function of the value.
export function stepper({ value = 0, min = -Infinity, max = Infinity, step = 1, integer = false, unit = "", onchange } = {}) {
  const input = h("input", { type: "text", inputMode: "decimal", value: formatNumber(value, integer), spellcheck: false });
  const wrap = h("div.stepper");
  const parse = () => {
    const text = input.value.replace(/[,\s]/g, "");
    if (text === "" || text === "-") return null;
    const number = Number(text);
    return Number.isFinite(number) ? number : NaN;
  };
  const commit = (next) => {
    let number = Math.min(max, Math.max(min, next));
    if (integer) number = Math.round(number);
    input.value = formatNumber(number, integer);
    wrap.classList.remove("invalid");
    if (onchange) onchange(number);
  };
  const bump = (direction) => {
    const current = parse();
    const base = Number.isFinite(current) ? current : 0;
    const size = typeof step === "function" ? step(base) : step;
    commit(Number((base + direction * size).toFixed(6)));
    sound.play("click");
  };
  input.addEventListener("focus", () => { input.value = String(parse() ?? ""); input.select(); });
  input.addEventListener("blur", () => {
    const number = parse();
    if (number === null || Number.isNaN(number)) {
      wrap.classList.add("invalid");
      return;
    }
    commit(number);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
    if (event.key === "ArrowUp") { event.preventDefault(); bump(1); }
    if (event.key === "ArrowDown") { event.preventDefault(); bump(-1); }
  });
  append(wrap, [
    h("button", { type: "button", tabIndex: -1, title: "Decrease", onclick: () => bump(-1) }, icon("minus")),
    input,
    unit ? h("span.unit", unit) : null,
    h("button", { type: "button", tabIndex: -1, title: "Increase", onclick: () => bump(1) }, icon("plus")),
  ]);
  wrap.set = (number) => { input.value = formatNumber(number, integer); wrap.classList.remove("invalid"); };
  wrap.input = input;
  return wrap;
}

function formatNumber(value, integer) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return integer || Number.isInteger(number) ? fmt(number) : String(number);
}

export function toggle({ checked = false, onchange, label = "", stateLabels = ["Off", "On"] } = {}) {
  const input = h("input", { type: "checkbox", checked });
  const state = h("span.state", checked ? stateLabels[1] : stateLabels[0]);
  input.addEventListener("change", () => {
    state.textContent = input.checked ? stateLabels[1] : stateLabels[0];
    sound.play("toggle", input.checked);
    if (onchange) onchange(input.checked);
  });
  const node = h("label.switch", input, h("span.track"), stateLabels.length ? state : null, label ? h("span", label) : null);
  node.input = input;
  node.set = (value) => {
    input.checked = Boolean(value);
    state.textContent = input.checked ? stateLabels[1] : stateLabels[0];
  };
  return node;
}

export function segmented(options, value, onchange) {
  const wrap = h("div.segmented");
  const thumb = h("div.thumb");
  wrap.append(thumb);
  const buttons = options.map((option) => {
    const button = h("button", { type: "button" }, option.label);
    button.addEventListener("click", () => {
      if (wrap.value === option.value) return;
      select(option.value);
      sound.play("click");
      if (onchange) onchange(option.value);
    });
    wrap.append(button);
    return { option, button };
  });
  const select = (next) => {
    wrap.value = next;
    for (const { option, button } of buttons) button.classList.toggle("on", option.value === next);
    const active = buttons.find((entry) => entry.option.value === next);
    requestAnimationFrame(() => {
      if (!active) return;
      thumb.style.width = `${active.button.offsetWidth}px`;
      thumb.style.transform = `translateX(${active.button.offsetLeft - 4}px)`;
      thumb.style.left = "4px";
    });
  };
  wrap.set = select;
  select(value);
  return wrap;
}

// Dropdown with type-to-find, keyboard navigation and descriptions.
export function select({ options, value, onchange, placeholder = "Choose..." }) {
  const button = h("button.select", { type: "button" });
  const label = h("span.ellipsis");
  button.append(label, icon("chevron"));
  let current = value;
  const render = () => {
    const option = options.find((entry) => equalValue(entry.value, current));
    label.textContent = option ? option.label : placeholder;
    label.classList.toggle("faint", !option);
  };
  button.addEventListener("click", () => {
    const rect = button.getBoundingClientRect();
    const pop = h("div.popover", { role: "listbox" });
    let highlighted = Math.max(0, options.findIndex((entry) => equalValue(entry.value, current)));
    const rows = options.map((option, index) => {
      const row = h("div.option", { class: equalValue(option.value, current) ? "on" : "" }, option.label);
      row.addEventListener("click", () => pick(index));
      row.addEventListener("mouseenter", () => mark(index));
      pop.append(row);
      return row;
    });
    const mark = (index) => {
      highlighted = index;
      rows.forEach((row, rowIndex) => row.classList.toggle("hl", rowIndex === index));
      rows[index] && rows[index].scrollIntoView({ block: "nearest" });
    };
    const close = () => {
      pop.remove();
      button.classList.remove("open");
      document.removeEventListener("mousedown", outside, true);
      document.removeEventListener("keydown", keys, true);
    };
    const pick = (index) => {
      current = options[index].value;
      render();
      close();
      sound.play("click");
      if (onchange) onchange(current);
    };
    const outside = (event) => {
      if (!pop.contains(event.target) && event.target !== button) close();
    };
    let typed = "";
    let typedTimer = null;
    const keys = (event) => {
      if (event.key === "Escape") { event.stopPropagation(); close(); return; }
      if (event.key === "ArrowDown") { event.preventDefault(); mark(Math.min(rows.length - 1, highlighted + 1)); return; }
      if (event.key === "ArrowUp") { event.preventDefault(); mark(Math.max(0, highlighted - 1)); return; }
      if (event.key === "Enter") { event.preventDefault(); pick(highlighted); return; }
      if (event.key.length === 1) {
        typed += event.key.toLowerCase();
        clearTimeout(typedTimer);
        typedTimer = setTimeout(() => { typed = ""; }, 700);
        const found = options.findIndex((entry) => String(entry.label).toLowerCase().startsWith(typed));
        if (found >= 0) mark(found);
      }
    };
    Object.assign(pop.style, {
      left: `${rect.left}px`,
      top: `${rect.bottom + 6}px`,
      minWidth: `${rect.width}px`,
    });
    document.body.append(pop);
    const popRect = pop.getBoundingClientRect();
    if (popRect.bottom > window.innerHeight - 12) pop.style.top = `${Math.max(12, rect.top - popRect.height - 6)}px`;
    button.classList.add("open");
    mark(highlighted);
    setTimeout(() => {
      document.addEventListener("mousedown", outside, true);
      document.addEventListener("keydown", keys, true);
    });
  });
  button.set = (next) => { current = next; render(); };
  render();
  return button;
}

function equalValue(a, b) {
  return a === b || (a != null && b != null && String(a) === String(b));
}

// Underlined tabs with a sliding ink bar.
export function tabs(items, value, onchange) {
  const bar = h("div.tabs", { role: "tablist" });
  const ink = h("div.ink");
  const buttons = items.map((item) => {
    const button = h("button.tab", { type: "button", role: "tab" },
      item.icon ? icon(item.icon) : null, h("span", item.label),
      item.count != null ? h("span.count", fmt(item.count)) : null);
    button.addEventListener("click", () => {
      if (bar.value === item.value) return;
      set(item.value);
      sound.play("click");
      onchange(item.value);
    });
    bar.append(button);
    return { item, button };
  });
  bar.append(ink);
  const set = (next) => {
    bar.value = next;
    for (const { item, button } of buttons) button.classList.toggle("on", item.value === next);
    requestAnimationFrame(() => {
      const active = buttons.find((entry) => entry.item.value === next);
      if (!active) return;
      ink.style.width = `${active.button.offsetWidth}px`;
      ink.style.transform = `translateX(${active.button.offsetLeft}px)`;
    });
  };
  bar.set = set;
  bar.setCount = (value, count) => {
    const entry = buttons.find((candidate) => candidate.item.value === value);
    const badge = entry && entry.button.querySelector(".count");
    if (badge) badge.textContent = fmt(count);
  };
  set(value);
  return bar;
}

// ---- Tooltips (any element with data-tip) --------------------------------------------

export function installTooltips() {
  let tip = null;
  let timer = null;
  const hide = () => {
    clearTimeout(timer);
    if (tip) tip.remove();
    tip = null;
  };
  document.addEventListener("mouseover", (event) => {
    const target = event.target.closest("[data-tip]");
    if (!target) return;
    hide();
    timer = setTimeout(() => {
      if (!document.contains(target)) return;
      tip = h("div.tooltip", { html: target.dataset.tip });
      document.body.append(tip);
      const rect = target.getBoundingClientRect();
      const tipRect = tip.getBoundingClientRect();
      let left = rect.left + rect.width / 2 - tipRect.width / 2;
      left = Math.max(10, Math.min(window.innerWidth - tipRect.width - 10, left));
      let top = rect.bottom + 9;
      if (top + tipRect.height > window.innerHeight - 10) top = rect.top - tipRect.height - 9;
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    }, 380);
  });
  document.addEventListener("mouseout", (event) => {
    if (event.target.closest("[data-tip]")) hide();
  });
  document.addEventListener("mousedown", hide);
}

// Interface sounds on hover/click for interactive elements.
export function installUiSounds() {
  document.addEventListener("mouseover", (event) => {
    const target = event.target.closest(".btn, .nav-item, .tab, .card-hover, .option, .pip");
    if (target && !target.contains(event.relatedTarget)) sound.play("hover");
  });
  document.addEventListener("click", (event) => {
    if (event.target.closest(".btn:not(.primary), .nav-item, .card-hover")) sound.play("click");
  });
}

// ---- Artwork ----------------------------------------------------------------------------

// Bump when the server changes which picture a type gets: type images are
// cached for a day, so a new version is the only way clients see the change.
const ART_VERSION = 2;

export function typeArt(typeID, size = 64, cls = "art-icon") {
  return h(`img.${cls.split(" ").join(".")}`, {
    src: `/img/type/${typeID}?size=${size}&v=${ART_VERSION}`,
    alt: "",
    loading: "lazy",
    decoding: "async",
    draggable: false,
  });
}

export function portrait(characterId, name, size = 64) {
  const frame = h("div.portrait", { style: { width: `${size}px`, height: `${size}px` } });
  const fallback = h("div.initials", { style: { fontSize: `${Math.round(size / 3)}px` } }, initials(name));
  frame.append(fallback);
  const img = h("img", { alt: "", loading: "lazy", draggable: false, style: { opacity: 0, transition: "opacity .5s" } });
  img.addEventListener("load", () => {
    img.style.opacity = 1;
    fallback.remove();
  });
  img.addEventListener("error", () => img.remove());
  img.src = `/img/portrait/${characterId}?size=${size > 128 ? 512 : 256}`;
  frame.append(img);
  return frame;
}

// ---- Numbers --------------------------------------------------------------------------

export function countUp(el, to, { format = (value) => fmt(value) } = {}) {
  el.textContent = format(Number(to) || 0);
}

// ---- Task progress -----------------------------------------------------------------------

const STEP_ICONS = { done: "check", failed: "x", running: null, pending: null, skipped: "minus" };

// Opens a progress dialog for a server task and resolves with its final state.
export function runTaskDialog(task, { title, text, successTitle = "Done", successText = "" } = {}) {
  return new Promise((resolve) => {
    const stepsHost = h("div.steps");
    const log = h("div.console.hidden");
    const result = h("div");
    const dialog = modal({
      title: title || task.title,
      text: text || "This takes a moment. You can watch each step below.",
      dismissible: false,
      body: h("div", stepsHost, result, log),
    });
    const render = (current) => {
      clear(stepsHost);
      for (const step of current.steps) {
        const mark = h("div.mark");
        if (step.state === "running") mark.append(h("div.spinner", { style: { width: "14px", height: "14px" } }));
        else if (STEP_ICONS[step.state]) mark.append(icon(STEP_ICONS[step.state]));
        stepsHost.append(h(`div.step.${step.state}`, mark, h("span", step.label)));
      }
      if (current.log && current.log.length) {
        log.classList.remove("hidden");
        log.textContent = current.log.slice(-120).join("\n");
        log.scrollTop = log.scrollHeight;
      }
    };
    followTask(task, render).then(async (final) => {
      render(final);
      if (final.state === "done") {
        sound.play("success");
        replace(result, h("div.callout.ok", { style: { marginTop: "12px" } }, icon("check"),
          h("div", h("b", successTitle), successText ? h("p", successText) : null)));
        await sleep(900);
        dialog.close(true);
      } else {
        sound.play("error");
        const error = final.error || { message: "The task failed." };
        replace(result, h("div.callout.bad", { style: { marginTop: "12px" } }, icon("alert"),
          h("div", h("b", error.hint || "Something went wrong"), h("p.selectable", error.message))));
        const close = h("button.btn.primary", "Close");
        close.addEventListener("click", () => dialog.close(false));
        dialog.box.append(h("div.modal-foot", close));
      }
      resolve(final);
    });
  });
}

// ---- Empty states -------------------------------------------------------------------------

export function empty(glyph, title, text, action) {
  return h("div.empty", h("div.art", icon(glyph)), h("h3", title), text ? h("p", text) : null, action || null);
}
