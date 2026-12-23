"use strict";
/**
 * app/core.js paint(): a held repaint and the Apply button.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/panelHeldPaint.test.js
 *
 * After a slider drag or a number box edit the field keeps focus and the section's
 * repaint is held. Pressing Apply then used to do nothing the first time: the
 * focus change repainted the button away between press and release, or the held
 * section never showed it as enabled.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createFakeDocument, mountModules } = require("./panelDom.js");

// A button list is all paint() reads of the markup while it holds: "label" or
// "label:off" per button stands for the HTML.
function buttons(markup) {
  return markup.split(",").map((part) => {
    const [label, off] = part.split(":");
    const button = {
      label,
      disabled: off === "off",
      cloneNode: () => ({ outerHTML: label, removeAttribute() {} }),
    };
    return button;
  });
}

async function mount() {
  const { document, listeners } = createFakeDocument();
  const timers = [];
  document.createElement = () => {
    let list = [];
    return { set innerHTML(value) { list = buttons(value); }, content: { querySelectorAll: () => list } };
  };
  const context = {
    console, Date, Math, JSON, document,
    setTimeout: (handler) => { timers.push(handler); return 0; },
  };
  context.globalThis = context;
  const { core } = await mountModules("core.js", context);
  const field = { tagName: "INPUT", id: "f" };
  const apply = { tagName: "BUTTON", closest: () => apply };
  const select = { tagName: "SELECT", closest: () => null };
  const live = buttons("Apply:off");
  const node = {
    innerHTML: "",
    contains: (target) => target === field || target === apply || target === select,
    querySelectorAll: () => live,
  };
  const fire = (type, target) => {
    for (const handler of listeners.get("document:" + type) || []) handler({ target });
    for (const handler of timers.splice(0)) handler();
  };
  return { core, document, node, field, apply, select, live, fire };
}

test("a held section is not repainted between press and release of its button", async () => {
  const { core, document, node, field, apply, fire } = await mount();
  const render = () => core.paint(node, "Apply", render);
  document.activeElement = field;
  render();
  assert.equal(node.innerHTML, "", "held while the caret is in the field");

  fire("pointerdown", apply);
  document.activeElement = apply;
  fire("focusout", field);
  assert.equal(node.innerHTML, "", "the pressed button is still there");

  fire("pointerup", apply);
  assert.equal(node.innerHTML, "Apply", "the section catches up once the button is released");
});

test("a held section still enables the button its field just made usable", async () => {
  const { core, document, node, field, live } = await mount();
  document.activeElement = field;
  core.paint(node, "Apply");
  assert.equal(live[0].disabled, false);
  core.paint(node, "Apply:off");
  assert.equal(live[0].disabled, true);
  core.paint(node, "Saving");
  assert.equal(live[0].disabled, true, "a different button is left alone");
  assert.equal(node.innerHTML, "");
});

test("a press on a dropdown with no release does not hold the next repaint", async () => {
  const { core, document, node, select, fire } = await mount();
  fire("pointerdown", select);
  document.activeElement = select;
  core.paint(node, "Apply");
  assert.equal(node.innerHTML, "Apply", "Escape and keyboard picks send no pointerup");
});

test("a value set back while the field has focus disables the button again", async () => {
  const { core, document, node, field, live } = await mount();
  core.paint(node, "Apply:off");
  document.activeElement = field;
  core.paint(node, "Apply");
  assert.equal(live[0].disabled, false);
  core.paint(node, "Apply:off");
  assert.equal(live[0].disabled, true, "the markup equals the painted one, the button still follows");
});
