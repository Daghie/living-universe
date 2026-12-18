// Pilot skills: every skill in the game, grouped, with clickable level pips.

import { h, clear, replace, fmt, compact, highlight, debounce, append } from "../dom.js";
import { icon } from "../icons.js";
import { store } from "../api.js";
import { toast, confirm, searchInput, segmented, empty, typeArt, countUp } from "../ui.js";
import { spForLevel } from "./pilotModel.js";

let view = { group: null, filter: "all", query: "" };

export function skillsTab(ctx) {
  const { draft, changed } = ctx;
  const node = h("div.skills-tab");
  const summaryHost = h("div.panel.skills-summary");
  const groupsHost = h("div.skill-groups");
  const listHost = h("div.skill-list");
  node.append(summaryHost, h("div.skills-body", h("div.panel.skill-groups-panel", groupsHost), h("div.skill-main", h("div.skill-toolbar"), listHost)));
  listHost.append(...[1, 2, 3, 4, 5].map(() => h("div.skeleton", { style: { height: "58px", marginBottom: "8px" } })));

  let catalog = [];
  let groups = [];

  const owned = (skill) => draft.skills[String(skill.typeID ?? skill.skillKey)];
  const levelOf = (skill) => {
    const record = owned(skill);
    return record ? Number(record.skillLevel ?? record.trainedSkillLevel ?? 0) : null;
  };

  function renderSummary() {
    const ownedCount = Object.keys(draft.skills).length;
    const maxed = Object.values(draft.skills).filter((skill) => Number(skill.skillLevel) >= 5).length;
    const total = h("b.ticker", "0");
    replace(summaryHost,
      h("div.skills-total",
        h("div.eyebrow", "Skill points"),
        total,
        h("span.faint", `${fmt(ownedCount)} skills known · ${fmt(maxed)} at level V · ${fmt(catalog.length)} in the game`)),
      h("div.skills-bulk",
        h("button.btn", { type: "button", onclick: ownedToFive, "data-tip": "Raise every skill this pilot already has to level V." }, icon("bolt"), h("span", "Known skills to V")),
        h("button.btn.primary", { type: "button", onclick: everythingToFive, "data-tip": "Teach every skill in the game at level V." }, icon("sparkle"), h("span", "Learn everything")),
        h("button.btn.subtle-danger", { type: "button", onclick: forgetAll, "data-tip": "Remove every skill from this pilot." }, icon("trash"), h("span", "Forget all"))));
    countUp(total, draft.skillPoints(), { format: (value) => fmt(value) });
  }

  function renderGroups() {
    clear(groupsHost);
    const allOwned = catalog.filter((skill) => owned(skill)).length;
    groupsHost.append(groupButton(null, "All skills", allOwned, catalog.length, progressFor(catalog)));
    for (const group of groups) {
      const members = catalog.filter((skill) => skill.groupName === group);
      groupsHost.append(groupButton(group, group, members.filter((skill) => owned(skill)).length, members.length, progressFor(members)));
    }
  }

  function progressFor(members) {
    if (!members.length) return 0;
    const levels = members.reduce((sum, skill) => sum + (levelOf(skill) || 0), 0);
    return levels / (members.length * 5);
  }

  function groupButton(group, label, ownedCount, total, progress) {
    const button = h("button.skill-group", { type: "button", class: view.group === group ? "on" : "" },
      h("div.row", h("span.grow.ellipsis", label), h("span.faint", `${ownedCount}/${total}`)),
      h("div.meter", h("i", { style: { width: `${Math.round(progress * 100)}%` } })));
    button.addEventListener("click", () => {
      view.group = group;
      renderGroups();
      renderList();
    });
    return button;
  }

  function visible() {
    const tokens = view.query.toLowerCase().split(/\s+/).filter(Boolean);
    return catalog.filter((skill) => {
      if (view.group && skill.groupName !== view.group) return false;
      if (view.filter === "owned" && !owned(skill)) return false;
      if (view.filter === "missing" && owned(skill)) return false;
      if (!tokens.length) return true;
      const hay = `${skill.itemName} ${skill.groupName}`.toLowerCase();
      return tokens.every((token) => hay.includes(token));
    });
  }

  function renderList() {
    clear(listHost);
    const skills = visible();
    if (!skills.length) {
      listHost.append(empty("skill", view.filter === "owned" ? "No known skills here" : "No skills match", view.filter === "owned" ? "Switch to All to see every skill you can teach." : "Try another search."));
      return;
    }
    let lastGroup = null;
    const frag = document.createDocumentFragment();
    for (const skill of skills) {
      if (!view.group && skill.groupName !== lastGroup) {
        frag.append(h("div.section-label", h("span", skill.groupName || "Other"), h("i")));
        lastGroup = skill.groupName;
      }
      frag.append(skillRow(skill));
    }
    listHost.append(frag);
  }

  function skillRow(skill) {
    const level = levelOf(skill);
    const has = level !== null;
    const row = h("div.skill-row", { class: has ? "" : "missing" });
    const pips = h("div.pips", { "aria-label": `Level ${level ?? 0} of 5` });
    for (let index = 1; index <= 5; index++) {
      const pip = h("button.pip", { type: "button", class: has && level >= index ? "on" : "", "data-tip": `Set to level ${["I", "II", "III", "IV", "V"][index - 1]}` });
      pip.addEventListener("click", () => {
        const target = has && level === index ? index - 1 : index;
        draft.setSkillLevel(skill, target);
        afterEdit(row, skill);
      });
      pips.append(pip);
    }
    const points = has ? Number(owned(skill).skillPoints) || 0 : 0;
    append(row, [
      typeArt(skill.typeID, 64, "art-icon skill-icon"),
      h("div.skill-name",
        h("b", highlight(skill.itemName, view.query)),
        h("span", view.group ? `Rank ${fmt(skill.skillRank)}` : `${skill.groupName} · rank ${fmt(skill.skillRank)}`)),
      pips,
      h("div.skill-sp", has ? h("b", compact(points)) : h("span.faint", "Not known"), has ? h("span", "SP") : null),
      has
        ? h("button.btn.ghost.icon.sm.subtle-danger", { type: "button", "data-tip": "Forget this skill", onclick: () => { draft.removeSkill(skill.typeID); afterEdit(row, skill); } }, icon("x"))
        : h("button.btn.ghost.icon.sm", { type: "button", "data-tip": "Learn at level V", onclick: () => { draft.setSkillLevel(skill, 5); afterEdit(row, skill); } }, icon("plus"))]);
    return row;
  }

  function afterEdit(row, skill) {
    row.replaceWith(skillRow(skill));
    renderSummary();
    renderGroups();
    changed();
  }

  async function ownedToFive() {
    const targets = catalog.filter((skill) => owned(skill) && levelOf(skill) < 5);
    if (!targets.length) {
      toast("Already maxed", "Every known skill is at level V.", "info");
      return;
    }
    for (const skill of targets) draft.setSkillLevel(skill, 5);
    refreshAll();
    toast(`${fmt(targets.length)} skills raised to V`, "Save the pilot to keep it.", "ok");
  }

  async function everythingToFive() {
    const targets = catalog.filter((skill) => levelOf(skill) !== 5 && skill.published !== false);
    if (!targets.length) {
      toast("Nothing left to learn", "This pilot already knows everything at level V.", "info");
      return;
    }
    const extra = targets.reduce((sum, skill) => sum + spForLevel(skill.skillRank, 5) - (owned(skill) ? Number(owned(skill).skillPoints) || 0 : 0), 0);
    const ok = await confirm({ title: "Learn every skill at level V?", text: `${fmt(targets.length)} skills change, adding about ${compact(extra)} skill points. Handy for testing; save to keep it.`, confirmLabel: "Learn everything", tone: "" });
    if (!ok) return;
    for (const skill of targets) draft.setSkillLevel(skill, 5);
    refreshAll();
    toast("Omniscient", `${draft.character.characterName} now knows every skill at level V (unsaved).`, "ok");
  }

  async function forgetAll() {
    const count = Object.keys(draft.skills).length;
    if (!count) return;
    const ok = await confirm({ title: "Forget every skill?", text: `All ${fmt(count)} skills are removed and the pilot's skill points drop to zero.`, confirmLabel: "Forget all", danger: true });
    if (!ok) return;
    for (const key of Object.keys(draft.skills)) draft.removeSkill(key);
    refreshAll();
  }

  function refreshAll() {
    renderSummary();
    renderGroups();
    renderList();
    changed();
  }

  store.loadCatalog().then((data) => {
    // The catalog covers published skills; keep any unusual skill the pilot
    // already owns so it can still be edited or removed.
    const known = new Map(data.skills.map((skill) => [String(skill.typeID), skill]));
    for (const [key, record] of Object.entries(draft.skills)) {
      if (!known.has(key)) {
        known.set(key, { skillKey: key, typeID: Number(key), itemName: record.itemName || `Skill ${key}`, groupName: record.groupName || "Other", groupID: record.groupID ?? null, skillRank: record.skillRank || 1, published: false });
      }
    }
    catalog = [...known.values()].sort((a, b) => (a.groupName || "").localeCompare(b.groupName || "") || a.itemName.localeCompare(b.itemName));
    groups = [...new Set(catalog.map((skill) => skill.groupName))];
    const toolbar = node.querySelector(".skill-toolbar");
    toolbar.append(
      h("div.grow", searchInput({ placeholder: "Find a skill", value: view.query, oninput: debounce((text) => { view.query = text; renderList(); }, 90) })),
      segmented([{ value: "all", label: "All" }, { value: "owned", label: "Known" }, { value: "missing", label: "Unknown" }], view.filter, (value) => { view.filter = value; renderList(); }));
    renderSummary();
    renderGroups();
    renderList();
  }, (error) => {
    replace(listHost, empty("alert", "The skill list could not load", error.message));
  });

  return node;
}
