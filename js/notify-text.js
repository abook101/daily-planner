// Daily Planner: the words on a phone notification (used by sw.js; tested in tests/notify.test.js).
//
// The Worker's ring carries no text, so the service worker asks the Worker for the
// items that are due and shows them with the rules below:
//   - one item: the title says what it is ("Reminder: Buy milk", "Study block due", "Chores due")
//   - several items at once: ONE notification, e.g. "Reminder, study block and chores due",
//     with one line per item underneath
//   - the Worker can't be reached (or the items were already collected): the app's own
//     copy of the upcoming events (saved by notify.js on every upload) names what came due
//     in the last 15 minutes. Only if that copy is empty too does it say "Something is due".
// The kind of each item comes from the start of its tag (the event id: "rem:", "study:", ...).
"use strict";

(function (root) {
  const RECENT_MS = 15 * 60000;   // same as the Worker: something up to 15 min late still counts
  const ORDER = ["reminder", "study", "timer", "chore", "digest", "other"];

  function kindOf(tag) {
    const t = String(tag || "");
    if (t.startsWith("rem:") || t.startsWith("nag:")) return "reminder";
    if (t.startsWith("study:")) return "study";
    if (t.startsWith("timer:")) return "timer";
    if (t.startsWith("chore:")) return "chore";
    if (t.startsWith("digest:")) return "digest";
    return "other";
  }

  // The title for one item on its own.
  function singleTitle(item, kind) {
    if (kind === "reminder") return "Reminder: " + item.title;
    if (kind === "study") return "Study block due";
    if (kind === "chore") return "Chores due";
    return item.title;
  }

  // One line per item when several are shown together.
  function line(item, kind) {
    const first = (s) => String(s || "").split(". ")[0].replace(/\.$/, "");
    if (kind === "reminder") return "Reminder: " + item.title + (String(item.tag).startsWith("nag:") ? " (still open)" : "");
    if (kind === "study") return "Study: " + first(item.body);
    if (kind === "timer") return "Study timer done: " + first(item.body);
    if (kind === "chore") return item.body;
    if (kind === "digest") return "Plan: " + item.body;
    return item.title + (item.body ? ": " + item.body : "");
  }

  function joinWords(words) {
    if (words.length < 2) return words.join("");
    return words.slice(0, -1).join(", ") + " and " + words[words.length - 1];
  }

  // items: [{ title, body, tag }] -> the notifications to show: [{ title, body, tag }]
  function describe(items) {
    items = (items || []).filter((i) => i && i.title);
    if (!items.length) return [{ title: "Daily Planner", body: "Something is due. Open the planner.", tag: "planner-generic" }];
    const withKind = items.map((i) => ({ item: i, kind: kindOf(i.tag) }));
    if (withKind.length === 1) {
      const { item, kind } = withKind[0];
      return [{ title: singleTitle(item, kind), body: item.body || "", tag: item.tag || undefined }];
    }
    withKind.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
    const count = (k) => withKind.filter((x) => x.kind === k).length;
    const words = [];
    const n = count("reminder");
    if (n) words.push(n === 1 ? "Reminder" : n + " reminders");
    if (count("study")) words.push("study block");
    if (count("timer")) words.push("study timer");
    if (count("chore")) words.push("chores");
    if (count("digest")) words.push("today's plan");
    const o = count("other");
    if (o) words.push(o === 1 ? "1 more" : o + " more");
    words[0] = words[0].charAt(0).toUpperCase() + words[0].slice(1);
    return [{
      title: joinWords(words) + " due",
      body: withKind.map(({ item, kind }) => line(item, kind)).join("\n"),
      tag: "due@" + withKind.map((x) => x.item.tag).sort().join("|"),
    }];
  }

  // saved: { events: [{ id, title, body, notifyAt, notify }] } (the app's copy) -> items that
  // came due in the last 15 minutes, shaped like the Worker's ({ title, body, tag }).
  function dueFromSaved(saved, nowMs) {
    const events = saved && Array.isArray(saved.events) ? saved.events : [];
    return events
      .filter((e) => e && e.notify !== false && Number.isFinite(e.notifyAt) && e.notifyAt <= nowMs && nowMs - e.notifyAt <= RECENT_MS)
      .map((e) => ({ title: e.title, body: e.body || "", tag: e.id + "@" + e.notifyAt }));
  }

  const api = { kindOf, describe, dueFromSaved, RECENT_MS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PlannerNotifyText = api;
})(typeof self !== "undefined" ? self : globalThis);
