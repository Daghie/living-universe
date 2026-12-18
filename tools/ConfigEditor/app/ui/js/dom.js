// Tiny DOM toolkit: h() builds elements, plus formatting helpers.

export function h(tag, props, ...children) {
  const [name, ...classes] = tag.split(".");
  const el = document.createElement(name || "div");
  if (classes.length) el.className = classes.join(" ");
  if (props && (typeof props !== "object" || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === "class") el.className = [el.className, value].filter(Boolean).join(" ");
      else if (key === "style" && typeof value === "object") Object.assign(el.style, value);
      else if (key === "dataset") Object.assign(el.dataset, value);
      else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === "html") el.innerHTML = value;
      else if (key === "value") el.value = value;
      else if (key in el && typeof value !== "string") el[key] = value;
      else el.setAttribute(key, value === true ? "" : value);
    }
  }
  append(el, children);
  return el;
}

export function append(parent, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return parent;
}

export function clear(el) {
  while (el.firstChild) el.firstChild.remove();
  return el;
}

export function replace(el, ...children) {
  clear(el);
  return append(el, children);
}

export const $ = (selector, root = document) => root.querySelector(selector);

export function debounce(fn, ms = 200) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function equal(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export function fmt(value, digits = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "-";
  return digits ? decimal.format(number) : integer.format(number);
}

export function compact(value) {
  const number = Number(value) || 0;
  const abs = Math.abs(number);
  const units = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (const [size, suffix] of units) {
    if (abs >= size) {
      const digits = abs >= size * 100 ? 0 : abs >= size * 10 ? 1 : 2;
      return `${Number((number / size).toFixed(digits))}${suffix}`;
    }
  }
  return integer.format(number);
}

export function initials(name) {
  return String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
}

export function plural(count, word, many = `${word}s`) {
  return `${fmt(count)} ${count === 1 ? word : many}`;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Wraps every match of `query` in <mark>.
export function highlight(text, query) {
  const value = String(text ?? "");
  if (!query) return document.createTextNode(value);
  const parts = value.split(new RegExp(`(${escapeRegExp(query)})`, "ig"));
  const frag = document.createDocumentFragment();
  parts.forEach((part, index) => frag.append(index % 2 ? h("mark", part) : part));
  return frag;
}
