"use strict";

// Disposable, owner-fed deadlines. An AVL tree keeps both the earliest lanes
// and the exact due backlog available without filtering/sorting every lane.
// One node per lane; replacement/deletion release the old entry immediately.
function createDueLanes() {
  const entries = new Map();
  let root = null, comparisons = 0;
  const height = node => node?.height || 0, size = node => node?.size || 0;
  function refresh(node) {
    node.height = 1 + Math.max(height(node.left), height(node.right));
    node.size = 1 + size(node.left) + size(node.right);
    return node;
  }
  function compare(a, b) {
    comparisons++;
    return a.dueAtMs - b.dueAtMs || a.laneID.localeCompare(b.laneID);
  }
  function left(node) {
    const next = node.right;
    node.right = next.left; next.left = refresh(node);
    return refresh(next);
  }
  function right(node) {
    const next = node.left;
    node.left = next.right; next.right = refresh(node);
    return refresh(next);
  }
  function balance(node) {
    refresh(node);
    if (height(node.left) - height(node.right) > 1) {
      if (height(node.left.left) < height(node.left.right)) node.left = left(node.left);
      return right(node);
    }
    if (height(node.right) - height(node.left) > 1) {
      if (height(node.right.right) < height(node.right.left)) node.right = right(node.right);
      return left(node);
    }
    return node;
  }
  function insert(node, entry) {
    if (!node) return { entry, left: null, right: null, height: 1, size: 1 };
    if (compare(entry, node.entry) < 0) node.left = insert(node.left, entry);
    else node.right = insert(node.right, entry);
    return balance(node);
  }
  function erase(node, entry) {
    if (!node) return null;
    const order = compare(entry, node.entry);
    if (order < 0) node.left = erase(node.left, entry);
    else if (order > 0) node.right = erase(node.right, entry);
    else {
      if (!node.left) return node.right;
      if (!node.right) return node.left;
      let next = node.right;
      while (next.left) next = next.left;
      node.entry = next.entry;
      node.right = erase(node.right, next.entry);
    }
    return balance(node);
  }
  function remove(laneID) {
    const old = entries.get(laneID);
    if (!old) return false;
    root = erase(root, old); entries.delete(laneID);
    return true;
  }
  function set(entry) {
    remove(entry.laneID);
    const row = { ...entry };
    entries.set(row.laneID, row); root = insert(root, row);
  }
  function takeDue(nowMs, limit) {
    const rows = [];
    while (root && rows.length < limit) {
      let first = root;
      while (first.left) { comparisons++; first = first.left; }
      comparisons++;
      if (first.entry.dueAtMs > nowMs) break;
      rows.push(first.entry); remove(first.entry.laneID);
    }
    return rows;
  }
  function countDue(nowMs) {
    let node = root, count = 0;
    while (node) {
      comparisons++;
      if (node.entry.dueAtMs <= nowMs) { count += 1 + size(node.left); node = node.right; }
      else node = node.left;
    }
    return count;
  }
  return { set, remove, takeDue, countDue, has: id => entries.has(id),
    clear() { root = null; entries.clear(); },
    get size() { return entries.size; }, get comparisons() { return comparisons; } };
}

module.exports = { createDueLanes };
