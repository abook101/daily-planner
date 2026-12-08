// Tests for phone notifications (js/notify.js): which events are important and
// when they ring, the settings checks, uploading to the Worker, turning
// notifications on, and the widget script. Fake storage / network / phone only.
//
//   - Browser: http://localhost:8000/tests/
//   - Node:    node tests/notify.test.js
"use strict";

(function () {
  const isNode = typeof module !== "undefined" && module.exports;
  const P = isNode ? require("../js/store.js") : window.PlannerData;
  const N = isNode ? require("../js/notify.js") : window.PlannerNotify;
  const NT = isNode ? require("../js/notify-text.js") : window.PlannerNotifyText;
  const L = isNode ? require("../js/plan.js") : window.PlannerLogic;
  const fs = isNode ? require("fs") : null;

  function fakeStorage() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  }
  const at = (d, hhmm) => { const [y, m, dd] = d.split("-").map(Number); const [h, mi] = hhmm.split(":").map(Number); return new Date(y, m - 1, dd, h, mi).getTime(); };
  const NOW = at("2026-11-27", "12:00");
  const CFG = { url: "https://w.example.workers.dev", key: "abcdefghijklmnop1234", morning: "08:00", study: "18:00", hourlyEnd: "22:00", lead: 10, kinds: { reminder: true, digest: true, study: true, timer: true, hourly: true } };
  const cfg = (kinds) => Object.assign({}, CFG, { kinds: Object.assign({}, CFG.kinds, kinds || {}) });
  const rem = (id, name, startDate, extra) => Object.assign({ id, name, startDate, endDate: null, time: null, description: "", location: "" }, extra || {});
  const build = (data, extra) => N.buildEvents(data, Object.assign({ nowMs: NOW, config: CFG }, extra || {}));
  const ids = (r) => r.events.map((e) => e.id);

  const tests = [];
  const test = (name, fn) => tests.push([name, fn]);
  function eq(a, b, msg) {
    const A = JSON.stringify(a), B = JSON.stringify(b);
    if (A !== B) throw new Error((msg || "not equal") + ": got " + A + ", expected " + B);
  }
  function ok(x, msg) { if (!x) throw new Error(msg || "expected true"); }
  function throws(fn, match) {
    try { fn(); } catch (e) { if (match && !String(e.message).includes(match)) throw new Error("wrong error: " + e.message); return; }
    throw new Error("expected an error");
  }

  // ----- settings -----
  test("settings: address and key are checked, nothing saved when wrong", () => {
    const st = fakeStorage();
    throws(() => N.setConfig(st, { url: "", key: CFG.key }), "Worker address");
    throws(() => N.setConfig(st, { url: "not a url!", key: CFG.key }), "doesn't look right");
    throws(() => N.setConfig(st, { url: CFG.url, key: "short" }), "16 characters");
    throws(() => N.setConfig(st, { url: CFG.url, key: "has a space in it 12345" }), "spaces");
    throws(() => N.setConfig(st, { url: CFG.url, key: CFG.key, morning: "8am" }), "Morning time");
    throws(() => N.setConfig(st, { url: CFG.url, key: CFG.key, study: "25:00" }), "Study reminder time");
    throws(() => N.setConfig(st, { url: CFG.url, key: CFG.key, lead: "999" }), "0 to 120");
    throws(() => N.setConfig(st, { url: CFG.url, key: CFG.key, hourlyEnd: "10pm" }), "Hourly until");
    eq(N.getConfig(st), null);
  });

  test("settings: address is tidied (https added, trailing slash removed) and defaults filled in", () => {
    const st = fakeStorage();
    const c = N.setConfig(st, { url: "  daily-planner-push.me.workers.dev/ ", key: CFG.key });
    eq(c.url, "https://daily-planner-push.me.workers.dev");
    eq([c.morning, c.study, c.lead], ["08:00", "18:00", 10]);
    eq(c.kinds, { reminder: true, digest: true, study: true, chore: true, timer: true, hourly: true });
    eq(c.hourlyEnd, "22:00");
  });

  test("settings: changing the Worker or key means subscribing again; changing only times does not", () => {
    const st = fakeStorage();
    N.setConfig(st, { url: CFG.url, key: CFG.key });
    st.setItem(N.KEYS.STATUS, JSON.stringify({ subscribed: true }));
    N.setConfig(st, { url: CFG.url, key: CFG.key, morning: "07:30" });
    eq(N.getStatus(st).subscribed, true);
    N.setConfig(st, { url: CFG.url, key: "another-key-0123456789" });
    eq(N.getStatus(st).subscribed, undefined);
  });

  // ----- events -----
  test("a timed reminder rings 10 minutes early; the widget counts to the real time", () => {
    const d = P.defaultData();
    d.reminders.push(rem("r1", "Dentist", "2026-11-28", { time: "14:00", location: "Clinic", description: "Bring card" }));
    const e = build(d).events.find((x) => x.id === "rem:r1:2026-11-28");
    eq(e.at, at("2026-11-28", "14:00"));
    eq(e.notifyAt, at("2026-11-28", "13:50"));
    eq(e.title, "Dentist");
    eq(e.body, "14:00 · Clinic — Bring card");
  });

  test("a reminder without a time rings at the morning time", () => {
    const d = P.defaultData();
    d.reminders.push(rem("r1", "Pay rent", "2026-11-30"));
    const e = build(d).events.find((x) => x.kind === "reminder");
    eq(e.at, at("2026-11-30", "08:00"));
    eq(e.notifyAt, e.at);
  });

  test("a multi-day reminder gets one event per day, only from today on and within a week", () => {
    const d = P.defaultData();
    d.reminders.push(rem("r1", "Course", "2026-11-25", { endDate: "2026-12-20", time: "09:00" }));
    const days = build(d).events.filter((x) => x.kind === "reminder").map((x) => x.id.split(":")[2]);
    eq(days[0], "2026-11-28", "today's 09:00 is already over");
    eq(days.length, 6);
    eq(days[5], "2026-12-03");
  });

  test("past and far-away reminders are left out; a reminder that was due 5 minutes ago is kept", () => {
    const d = P.defaultData();
    d.reminders.push(rem("old", "Old", "2026-11-20"), rem("far", "Far", "2026-12-25"), rem("just", "Just", "2026-11-27", { time: "12:00" }));
    eq(build(d, { nowMs: NOW + 5 * 60000 }).events.filter((x) => x.kind === "reminder").map((x) => x.id), ["rem:just:2026-11-27"]);
  });

  test("morning plan: tomorrow's is included, today's is dropped once its time has passed", () => {
    const r = build(P.defaultData());
    ok(ids(r).includes("digest:2026-11-28"));
    ok(!ids(r).includes("digest:2026-11-27"));
    const early = build(P.defaultData(), { nowMs: at("2026-11-27", "07:00") });
    ok(ids(early).includes("digest:2026-11-27"));
    const text = early.events.find((e) => e.id === "digest:2026-11-27").body;
    ok(text.includes("Study:") && text.includes("Chores:"), text);
  });

  test("chore ping: at the chores time, lists today's chores not done yet, not on the widget", () => {
    const d = P.defaultData();
    const c = cfg({ chore: true }); c.chores = "18:00";
    const ping = (data) => N.buildEvents(data, { nowMs: NOW, config: c }).events.find((e) => e.id === "chore:2026-11-27");
    const open = L.planDay(d, "2026-11-27").chores.chores.filter((x) => !x.done).map((x) => x.name);
    ok(open.length > 0, "the default data has chores due");
    const e = ping(d);
    ok(e, "rings today");
    eq([e.at, e.title, e.body, e.widget], [at("2026-11-27", "18:00"), "Chores due", "Chores: " + open.join(", "), false]);
    ok(N.buildEvents(d, { nowMs: NOW, config: c }).events.some((x) => x.id === "chore:2026-11-28"), "tomorrow's too");
    const done = P.defaultData();
    for (const ch of done.chores) ch.lastDone = "2026-11-27";
    ok(!ping(done), "quiet once every chore is done");
    ok(!N.buildEvents(d, { nowMs: NOW, config: cfg({ chore: false }) }).events.some((x) => x.kind === "chore"), "switch off");
    ok(!N.buildEvents(d, { nowMs: at("2026-11-27", "18:30"), config: c }).events.some((x) => x.id === "chore:2026-11-27"), "gone after its time");
  });

  test("settings: chores time defaults to 18:00 and must be a time", () => {
    const st = fakeStorage();
    eq(N.setConfig(st, { url: CFG.url, key: CFG.key }).chores, "18:00");
    eq(N.setConfig(st, { url: CFG.url, key: CFG.key, chores: "19:30" }).chores, "19:30");
    throws(() => N.setConfig(st, { url: CFG.url, key: CFG.key, chores: "7pm" }), "Chores time");
  });

  // ----- the words on a notification (js/notify-text.js) -----
  test("notification text: one item says what it is", () => {
    eq(NT.describe([{ title: "Buy milk", body: "Rewe", tag: "rem:r1:2026-11-27@1" }]), [{ title: "Reminder: Buy milk", body: "Rewe", tag: "rem:r1:2026-11-27@1" }]);
    eq(NT.describe([{ title: "Bins", body: "Still open.", tag: "nag:r2:2026-11-27:1@1" }])[0].title, "Reminder: Bins");
    eq(NT.describe([{ title: "Study time", body: "Maths · 45 min. Start the timer in the planner.", tag: "study:2026-11-27@1" }])[0].title, "Study block due");
    eq(NT.describe([{ title: "Chores due", body: "Chores: Hoovering", tag: "chore:2026-11-27@1" }])[0].title, "Chores due");
    eq(NT.describe([{ title: "Daily Planner", body: "Test: notifications work.", tag: "test@5" }])[0].title, "Daily Planner");
  });

  test("notification text: several at once become one notification naming each kind", () => {
    const r = NT.describe([
      { title: "Chores due", body: "Chores: Hoovering, Laundry", tag: "chore:2026-11-27@9" },
      { title: "Study time", body: "Maths · 45 min. Start the timer in the planner.", tag: "study:2026-11-27@9" },
      { title: "Buy milk", body: "", tag: "rem:a:2026-11-27@9" },
    ]);
    eq(r.length, 1);
    eq(r[0].title, "Reminder, study block and chores due");
    eq(r[0].body, "Reminder: Buy milk\nStudy: Maths · 45 min\nChores: Hoovering, Laundry");
    const two = NT.describe([{ title: "A", tag: "rem:a@1" }, { title: "B", tag: "nag:b:1@1" }]);
    eq([two[0].title, two[0].body], ["2 reminders due", "Reminder: A\nReminder: B (still open)"]);
  });

  test("notification text: nothing at all -> the plain note", () => {
    eq(NT.describe([])[0].body, "Something is due. Open the planner.");
  });

  test("notification text: the app's copy names what came due in the last 15 minutes, with the Worker's tags", () => {
    const saved = { events: [
      { id: "study:2026-11-27", title: "Study time", body: "Maths", notifyAt: 1000, notify: true },
      { id: "chore:2026-11-27", title: "Chores due", body: "Chores: Mopping", notifyAt: 1000, notify: true },
      { id: "old", title: "Old", notifyAt: 1000 - 16 * 60000, notify: true },
      { id: "later", title: "Later", notifyAt: 5000, notify: true },
      { id: "off", title: "Off", notifyAt: 1000, notify: false },
    ] };
    const items = NT.dueFromSaved(saved, 2000);
    eq(items.map((i) => i.tag), ["study:2026-11-27@1000", "chore:2026-11-27@1000"]);
    eq(NT.describe(items)[0].title, "Study block and chores due");
    eq(NT.dueFromSaved(null, 2000), []);
  });

  test("upload also leaves a copy of the events for the service worker", async () => {
    const st = subscribedStorage(), f = fakeFetch({ "/events": { body: { ok: true } } });
    const store = {};
    const cachesApi = { open: async (name) => ({ put: async (k, v) => { store[name + "/" + k] = JSON.parse(await v.text()); } }) };
    await N.syncEvents({ data: P.defaultData(), storage: st, fetchFn: f, nowMs: NOW, caches: cachesApi });
    const copy = store[N.SW_CACHE + "/" + N.SW_EVENTS];
    ok(copy && copy.events.length > 0);
    ok(copy.events.every((e) => typeof e.id === "string" && Number.isFinite(e.notifyAt)));
  });

  test("study nudge: only today, quiet once all of today's blocks are logged", () => {
    const d = P.defaultData();
    const nudge = () => build(d).events.find((e) => e.id === "study:2026-11-27");
    ok(nudge());
    const blocks = L.planDay(d, "2026-11-27").study.blocks;
    // part of the first block: still nudges, with what's left
    d.studySessions.push({ id: "s1", subjectId: blocks[0].subjectId, minutes: 20, date: "2026-11-27" });
    ok(nudge().body.includes("25 min to go"), nudge().body);
    // first block done in two mini-sessions: nudge moves to the second block
    d.studySessions.push({ id: "s2", subjectId: blocks[0].subjectId, minutes: 25, date: "2026-11-27" });
    ok(nudge().body.startsWith(blocks[1].subjectName), nudge().body);
    // second block done in one go: no nudge
    d.studySessions.push({ id: "s3", subjectId: blocks[1].subjectId, minutes: 50, date: "2026-11-27" });
    ok(!nudge());
  });

  test("a running study timer rings when the block is over", () => {
    const timer = { subjectId: "x", subjectName: "Statics", minutes: 45, startedAt: NOW - 10 * 60000 };
    const e = build(P.defaultData(), { timer }).events.find((x) => x.kind === "timer");
    eq(e.at, NOW + 35 * 60000);
    ok(e.body.includes("Statics"));
  });

  test("each kind can be switched off", () => {
    const d = P.defaultData();
    d.reminders.push(rem("r1", "X", "2026-11-28", { time: "10:00" }));
    const timer = { subjectId: "x", subjectName: "S", minutes: 45, startedAt: NOW };
    const kinds = (r) => [...new Set(r.events.map((e) => e.kind))].sort();
    eq(kinds(N.buildEvents(d, { nowMs: NOW, config: CFG, timer })), ["digest", "reminder", "study", "timer"]);
    eq(kinds(N.buildEvents(d, { nowMs: NOW, config: cfg({ reminder: false, timer: false }), timer })), ["digest", "study"]);
    eq(N.buildEvents(d, { nowMs: NOW, config: cfg({ reminder: false, digest: false, study: false, timer: false }), timer }).events, []);
  });

  test("the next exam goes to the widget as a countdown line", () => {
    const d = P.defaultData();
    const r = build(d);
    ok(r.exam && r.exam.name && r.exam.at > NOW);
    d.subjects.forEach((s) => { s.examDate = null; });
    eq(build(d).exam, null);
  });

  test("events come out sorted and the same input always gives the same output", () => {
    const d = P.defaultData();
    d.reminders.push(rem("a", "A", "2026-11-29", { time: "09:00" }), rem("b", "B", "2026-11-28", { time: "09:00" }));
    const r = build(d);
    eq(r.events.map((e) => e.at), r.events.map((e) => e.at).sort((a, b) => a - b));
    eq(JSON.stringify(build(d)), JSON.stringify(r));
  });

  // ----- hourly nags, done, carry over, widget Today list -----
  const nagsOf = (r) => r.events.filter((e) => e.kind === "nag");
  const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
  const allDay = (extra) => Object.assign(rem("a", "Call landlord", "2026-11-27"), extra || {});

  test("an all-day reminder nags every hour from the next full hour until 22:00 (today and tomorrow)", () => {
    const d = P.defaultData(); d.reminders.push(allDay());
    const nags = nagsOf(build(d));
    const today = nags.filter((e) => e.id.includes("2026-11-27"));
    eq(today.map((e) => hhmm(e.at)), ["13:00", "14:00", "15:00", "16:00", "17:00", "18:00", "19:00", "20:00", "21:00", "22:00"]);
    ok(today.every((e) => e.notify === true && e.widget === false && e.title === "Call landlord"));
    eq(nags.filter((e) => e.id.includes("2026-11-28")).length, 0, "a reminder for today doesn't nag tomorrow unless carried over");
  });

  test("nags: the end time is a setting, they can be switched off globally or per reminder, and timed reminders never nag", () => {
    const d = P.defaultData(); d.reminders.push(allDay());
    eq(nagsOf(build(d, { config: Object.assign({}, CFG, { hourlyEnd: "15:00" }) })).map((e) => hhmm(e.at)), ["13:00", "14:00", "15:00"]);
    eq(nagsOf(build(d, { config: cfg({ hourly: false }) })).length, 0);
    const d2 = P.defaultData(); d2.reminders.push(allDay({ hourly: false }), rem("t", "Timed", "2026-11-27", { time: "20:00" }));
    eq(nagsOf(build(d2)).length, 0);
  });

  test("an all-day reminder for tomorrow nags tomorrow from 09:00, but not the day after", () => {
    const d = P.defaultData(); d.reminders.push(rem("a", "A", "2026-11-28"), rem("b", "B", "2026-11-29"));
    const nags = nagsOf(build(d));
    eq(nags.filter((e) => e.id.startsWith("nag:a")).map((e) => hhmm(e.at))[0], "09:00");
    eq(nags.filter((e) => e.id.startsWith("nag:b")).length, 0);
  });

  test("marking a reminder done removes it from that day's events and nags", () => {
    const d = P.defaultData(); d.reminders.push(allDay({ doneDates: ["2026-11-27"] }), rem("t", "Timed", "2026-11-27", { time: "20:00", doneDates: ["2026-11-27"] }));
    const r = build(d);
    eq(r.events.filter((e) => e.kind === "reminder" || e.kind === "nag"), []);
    eq(r.today.items, []);
  });

  test("done on one day of a multi-day reminder doesn't silence the other days", () => {
    const d = P.defaultData();
    d.reminders.push(rem("m", "Course", "2026-11-27", { endDate: "2026-11-29", time: "09:00", doneDates: ["2026-11-28"] }));
    const days = build(d).events.filter((e) => e.kind === "reminder").map((e) => e.id.split(":")[2]);
    eq(days, ["2026-11-29"], "today's 09:00 is over, the 28th is done, the 29th is left");
  });

  test("carry over: an unfinished reminder comes back the next day with nags, until it is done", () => {
    const d = P.defaultData(); d.reminders.push(allDay({ startDate: "2026-11-25", carryOver: true }));
    const r = build(d);
    const today = r.events.filter((e) => e.id.startsWith("rem:a:2026-11-27"));
    eq(today.length, 0, "its 08:00 on the 27th is over");
    ok(nagsOf(r).some((e) => e.id.includes("2026-11-27")), "nags today");
    const tomorrow = r.events.find((e) => e.id === "rem:a:2026-11-28");
    ok(tomorrow && tomorrow.body.startsWith("Carried over"), "morning notification tomorrow");
    eq(r.today.items, [{ title: "Call landlord", carried: true }]);
    d.reminders[0].doneDates = ["2026-11-27"];
    const done = build(d);
    eq(done.events.filter((e) => e.kind === "reminder" || e.kind === "nag"), []);
    eq(done.today.items, []);
  });

  test("without carry over an unfinished reminder is simply over the next day", () => {
    const d = P.defaultData(); d.reminders.push(allDay({ startDate: "2026-11-25" }));
    const r = build(d);
    eq(r.events.filter((e) => e.kind === "reminder" || e.kind === "nag"), []);
    eq(r.today.items, []);
  });

  const withRems = (list) => Object.assign(P.defaultData(), { reminders: list });

  test("a weekly reminder rings on its weekday each week, 4 weeks ahead, and nowhere else", () => {
    // NOW is Fri 27 Nov 2026 12:00; weekly 0 = Sunday
    const r = build(withRems([rem("w", "See Sam", "2026-11-01", { time: "18:00", weekly: 0, doneDates: [] })]), { config: cfg({ digest: false, study: false }) });
    eq(ids(r), ["rem:w:2026-11-29", "rem:w:2026-12-06", "rem:w:2026-12-13", "rem:w:2026-12-20"]);
    eq(r.events[0].notifyAt, at("2026-11-29", "17:50"));
  });

  test("a weekly reminder: done this week, stopped (end date) or all-day with nags", () => {
    const c = cfg({ digest: false, study: false });
    const done = build(withRems([rem("w", "See Sam", "2026-11-01", { time: "18:00", weekly: 0, doneDates: ["2026-11-29"] })]), { config: c });
    ok(!ids(done).includes("rem:w:2026-11-29") && ids(done).includes("rem:w:2026-12-06"), "only this week is silenced");
    const stopped = build(withRems([rem("w", "See Sam", "2026-11-01", { time: "18:00", weekly: 0, endDate: "2026-11-22", doneDates: [] })]), { config: c });
    eq(ids(stopped), []);
    // Saturday all-day weekly reminder: tomorrow (Sat 28) rings at 08:00 and nags from 09:00
    const allDay = build(withRems([rem("s", "Laundry money", "2026-11-01", { weekly: 6, doneDates: [] })]), { config: c });
    ok(ids(allDay).includes("rem:s:2026-11-28") && ids(allDay).includes("nag:s:2026-11-28:1"), ids(allDay).join(","));
    ok(!ids(allDay).some((x) => x.includes("2026-11-27")), "not on other weekdays");
  });

  test("a weekly reminder with carry over that wasn't done last week comes back today", () => {
    const r = build(withRems([rem("w", "See Sam", "2026-11-01", { weekly: 0, carryOver: true, hourly: false, doneDates: [] })]), { config: cfg({ digest: false, study: false }) });
    ok(ids(r).includes("rem:w:2026-11-28"), ids(r).join(","));
    ok(r.events.find((e) => e.id === "rem:w:2026-11-28").body.includes("2026-11-22"), "says which week");
  });

  test("the widget's Today list has open all-day reminders only (timed ones have their own countdown)", () => {
    const d = P.defaultData();
    d.reminders.push(allDay(), rem("t", "Timed", "2026-11-27", { time: "20:00" }), rem("f", "Future", "2026-11-29"));
    eq(build(d).today, { day: "2026-11-27", items: [{ title: "Call landlord", carried: false }] });
  });

  test("the widget script lists today's all-day reminders", async () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const texts = [];
    class ListWidget { setPadding() {} addSpacer() {} addText(t) { texts.push(t); return { font: null, textColor: null, lineLimit: 0 }; } addDate() { return { applyTimerStyle() {} }; } }
    const pad = (n) => String(n).padStart(2, "0");
    const n = new Date(), day = n.getFullYear() + "-" + pad(n.getMonth() + 1) + "-" + pad(n.getDate());
    const body = { now: Date.now(), events: [], exam: null, today: { day, items: [{ title: "Call landlord", carried: false }, { title: "Pay rent", carried: true }, { title: "C", carried: false }, { title: "D", carried: false }] } };
    const Request = class { async loadJSON() { return body; } };
    const files = new Map();
    const FileManager = { local: () => ({ joinPath: (a, b) => b, documentsDirectory: () => "", writeString: (p, t) => files.set(p, t), readString: (p) => files.get(p) }) };
    const Font = new Proxy({}, { get: () => () => ({}) });
    const Color = class { static white() { return {}; } };
    await new AsyncFunction("config", "Script", "ListWidget", "Color", "Font", "Request", "FileManager", N.widgetScript(CFG))(
      { runsInWidget: true }, { setWidget() {}, complete() {} }, ListWidget, Color, Font, Request, FileManager);
    ok(texts.includes("TODAY"), texts.join("|"));
    ok(texts.includes("\u2022 Call landlord") && texts.includes("\u2022 Pay rent (carried over)"), texts.join("|"));
    ok(texts.includes("+1 more"), "only 3 shown");
    body.today.day = "1999-01-01"; texts.length = 0;
    await new AsyncFunction("config", "Script", "ListWidget", "Color", "Font", "Request", "FileManager", N.widgetScript(CFG))(
      { runsInWidget: true }, { setWidget() {}, complete() {} }, ListWidget, Color, Font, Request, FileManager);
    ok(!texts.includes("TODAY"), "a list from another day is not shown");
  });

  // ----- talking to the Worker -----
  const fakeFetch = (routes) => {
    const calls = [];
    const fn = async (url, opts) => {
      calls.push({ url, opts });
      const path = url.replace(CFG.url, "");
      const r = routes[path] || routes["*"] || { status: 404, body: { error: "nf" } };
      if (r.throw) throw r.throw;
      return { ok: (r.status || 200) < 300, status: r.status || 200, json: async () => r.body };
    };
    fn.calls = calls;
    return fn;
  };
  const subscribedStorage = (extra) => {
    const st = fakeStorage();
    st.setItem(N.KEYS.CONFIG, JSON.stringify(CFG));
    st.setItem(N.KEYS.STATUS, JSON.stringify(Object.assign({ subscribed: true }, extra || {})));
    return st;
  };

  test("upload: sends the events with the key, and skips when nothing changed", async () => {
    const st = subscribedStorage(), f = fakeFetch({ "/events": { body: { ok: true } } });
    const args = { data: P.defaultData(), storage: st, fetchFn: f, nowMs: NOW };
    const r1 = await N.syncEvents(args);
    ok(r1.ok && !r1.skipped, r1.message);
    eq(f.calls[0].opts.headers.Authorization, "Bearer " + CFG.key);
    ok(JSON.parse(f.calls[0].opts.body).events.length > 0);
    const r2 = await N.syncEvents(Object.assign({}, args, { nowMs: NOW + 60000 }));
    ok(r2.skipped);
    eq(f.calls.length, 1);
    await N.syncEvents(Object.assign({}, args, { nowMs: NOW + 7 * 3600000 }));
    eq(f.calls.length, 2, "uploads again after 6 hours");
    const d2 = P.defaultData(); d2.reminders.push(rem("n", "New", "2026-11-28", { time: "10:00" }));
    await N.syncEvents({ data: d2, storage: st, fetchFn: f, nowMs: NOW + 8 * 3600000 });
    eq(f.calls.length, 3, "a change uploads at once");
  });

  test("upload: not set up or not subscribed -> nothing is sent", async () => {
    const f = fakeFetch({});
    ok((await N.syncEvents({ data: P.defaultData(), storage: fakeStorage(), fetchFn: f, nowMs: NOW })).skipped);
    const st = fakeStorage(); st.setItem(N.KEYS.CONFIG, JSON.stringify(CFG));
    ok((await N.syncEvents({ data: P.defaultData(), storage: st, fetchFn: f, nowMs: NOW })).skipped);
    eq(f.calls.length, 0);
  });

  test("after an upload error the app waits a minute before trying again", async () => {
    const st = subscribedStorage(), f = fakeFetch({ "/events": { status: 503, body: {} } });
    const args = { data: P.defaultData(), storage: st, fetchFn: f, nowMs: NOW };
    await N.syncEvents(args);
    ok((await N.syncEvents(Object.assign({}, args, { nowMs: NOW + 5000 }))).skipped);
    eq(f.calls.length, 1);
    await N.syncEvents(Object.assign({}, args, { nowMs: NOW + 61000 }));
    eq(f.calls.length, 2);
  });

  test("upload errors say what to do, and are remembered for the screen", async () => {
    const st = subscribedStorage();
    const wrong = await N.syncEvents({ data: P.defaultData(), storage: st, fetchFn: fakeFetch({ "/events": { status: 401, body: {} } }), nowMs: NOW });
    ok(!wrong.ok && wrong.message.includes("API_KEY"));
    ok(N.statusLine(st, NOW).startsWith("Problem:"));
    const off = await N.syncEvents({ data: P.defaultData(), storage: st, fetchFn: fakeFetch({ "/events": { throw: new TypeError("x") } }), nowMs: NOW + 61000 });
    ok(off.message.includes("Can't reach the Worker"));
  });

  // ----- turning notifications on -----
  function fakePhone(over) {
    const log = { subscribeOpts: null, unsub: 0, cached: null };
    const sub = { toJSON: () => ({ endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "p", auth: "a" } }) };
    const reg = { pushManager: {
      getSubscription: async () => ({ unsubscribe: async () => { log.unsub++; } }),
      subscribe: async (o) => { log.subscribeOpts = o; return sub; },
    } };
    const env = Object.assign({
      navigator: { serviceWorker: { ready: Promise.resolve(reg) } }, hasPushManager: true,
      Notification: { permission: "default", requestPermission: async () => "granted" },
      caches: { open: async () => ({ put: async (k, v) => { log.cached = JSON.parse(await v.text()); } }) },
      fetchFn: fakeFetch({ "/vapid": { body: { publicKey: "BAAA" } }, "/subscribe": { body: { ok: true } } }),
    }, over || {});
    return { env, log };
  }
  const configured = () => { const st = fakeStorage(); N.setConfig(st, CFG); return st; };

  test("turn on: asks permission, subscribes, tells the Worker, shares the key with the service worker", async () => {
    const st = configured(), { env, log } = fakePhone();
    const r = await N.enablePush(st, env);
    ok(r.ok, r.message);
    eq(log.subscribeOpts.userVisibleOnly, true);
    eq(log.unsub, 1, "an old subscription is replaced");
    eq(log.cached, { url: CFG.url, key: CFG.key });
    eq(JSON.parse(env.fetchFn.calls[1].opts.body).subscription.endpoint, "https://web.push.apple.com/abc");
    eq(N.getStatus(st).subscribed, true);
  });

  test("turn on: refusing permission, no push support and a wrong key all give a clear message", async () => {
    const denied = fakePhone({ Notification: { permission: "default", requestPermission: async () => "denied" } });
    const a = await N.enablePush(configured(), denied.env);
    ok(!a.ok && a.message.includes("Settings > Notifications"));
    const b = await N.enablePush(configured(), fakePhone({ hasPushManager: false }).env);
    ok(!b.ok && b.message.includes("home-screen icon"));
    const c = await N.enablePush(configured(), fakePhone({ fetchFn: fakeFetch({ "*": { status: 401, body: {} } }) }).env);
    ok(!c.ok && c.message.includes("key is wrong"));
    const d = await N.enablePush(fakeStorage(), fakePhone().env);
    ok(!d.ok && d.message.includes("Save the Worker address"));
  });

  // ----- widget script + service worker -----
  test("the widget script has this phone's address and key and is valid JavaScript", () => {
    const s = N.widgetScript(CFG);
    ok(s.includes(JSON.stringify(CFG.url)) && s.includes(JSON.stringify(CFG.key)));
    ok(s.includes("applyTimerStyle"), "live countdown");
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    new AsyncFunction("config", "Script", "ListWidget", "Color", "Font", "Request", "FileManager", s);
  });

  test("the widget script shows the next event with a timer (run against a fake Scriptable)", async () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const seen = { texts: [], dates: 0, timer: 0, widget: null };
    class ListWidget {
      setPadding() {} addSpacer() {}
      addText(t) { seen.texts.push(t); return { font: null, textColor: null, lineLimit: 0 }; }
      addDate() { seen.dates++; return { applyTimerStyle() { seen.timer++; }, font: null, textColor: null }; }
    }
    const Font = new Proxy({}, { get: () => () => ({}) });
    const Color = class { constructor() {} static white() { return {}; } };
    const Request = class { async loadJSON() { return { now: Date.now(), events: [{ id: "a", kind: "reminder", title: "Dentist", body: "Clinic", at: Date.now() + 3600000 }], exam: null }; } };
    const files = new Map();
    const FileManager = { local: () => ({ joinPath: (a, b) => b, documentsDirectory: () => "", writeString: (p, t) => files.set(p, t), readString: (p) => files.get(p) }) };
    const Script = { setWidget: (w) => { seen.widget = w; }, complete() {} };
    await new AsyncFunction("config", "Script", "ListWidget", "Color", "Font", "Request", "FileManager", N.widgetScript(CFG))(
      { runsInWidget: true }, Script, ListWidget, Color, Font, Request, FileManager);
    ok(seen.widget, "widget set");
    ok(seen.texts.includes("Dentist"), seen.texts.join("|"));
    ok(seen.texts.includes("REMINDER"), "friendly label: " + seen.texts.join("|"));
    ok(!seen.texts.some((t) => /digest/i.test(t)), "no raw 'DIGEST'");
    eq([seen.dates, seen.timer], [1, 1]);
    ok(files.size === 1, "last answer cached for offline");
  });

  if (isNode) {
    const root = require("path").join(__dirname, "..");
    test("the service worker shows notifications and lists the new file", () => {
      const sw = fs.readFileSync(root + "/sw.js", "utf8");
      ok(sw.includes('addEventListener("push"') && sw.includes('"js/notify.js"') && sw.includes('"js/notify-ui.js"'));
      ok(sw.includes('"js/notify-text.js"') && sw.includes('importScripts("js/notify-text.js")'), "sw loads and stores the notification words");
      ok(fs.readFileSync(root + "/index.html", "utf8").includes('src="js/notify.js"'));
    });
  }

  async function run(log) {
    let passed = 0, failed = 0;
    for (const [name, fn] of tests) {
      try { await fn(); passed++; log(true, name); }
      catch (e) { failed++; log(false, name, e.message); }
    }
    return { passed, failed };
  }

  if (isNode) {
    run((good, name, err) => console.log((good ? "  PASS " : "  FAIL ") + name + (err ? "\n       " + err : "")))
      .then(({ passed, failed }) => { console.log("\n" + passed + " passed, " + failed + " failed"); process.exitCode = failed ? 1 : 0; });
  } else {
    window.runNotifyTests = run;
  }
})();
