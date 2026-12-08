// Tests for holiday mode: saving holidays (store.js), the plan on holiday
// days (plan.js), and what still rings or shows on the widget (notify.js).
//
//   - Browser: http://localhost:8000/tests/
//   - Node:    node tests/holiday.test.js
"use strict";

(function () {
  const isNode = typeof module !== "undefined" && module.exports;
  const P = isNode ? require("../js/store.js") : window.PlannerData;
  const L = isNode ? require("../js/plan.js") : window.PlannerLogic;
  const N = isNode ? require("../js/notify.js") : window.PlannerNotify;

  function fakeStorage(initial) {
    const m = new Map(Object.entries(initial || {}));
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), keys: () => [...m.keys()] };
  }
  // "Today" is 8 Dec 2026 unless a test moves the clock.
  let clock = new Date(2026, 11, 8, 12, 0);
  const newStore = (st) => P.createStore(st || fakeStorage(), { now: () => clock });
  const at = (d, hhmm) => { const [y, m, dd] = d.split("-").map(Number); const [h, mi] = hhmm.split(":").map(Number); return new Date(y, m - 1, dd, h, mi).getTime(); };
  const CFG = { url: "https://w.example.workers.dev", key: "abcdefghijklmnop1234", morning: "08:00", study: "18:00", hourlyEnd: "22:00", lead: 10, kinds: { reminder: true, digest: true, study: true, timer: true, hourly: true } };
  const rem = (id, name, startDate, extra) => Object.assign({ id, name, startDate, endDate: null, time: null, description: "", location: "", doneDates: [], carryOver: false, hourly: true, weekly: null }, extra || {});
  const onHoliday = (d, start, end) => { d.holidays = [{ start, end: end === undefined ? null : end }]; return d; };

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

  // ----- saving -----
  test("start a holiday today with no end date, then end it the same day (removed)", () => {
    clock = new Date(2026, 11, 8, 12, 0);
    const s = newStore();
    s.startHoliday({});
    eq(s.get().holidays, [{ start: "2026-12-08", end: null }]);
    eq(P.holidayOn(s.get().holidays, "2027-03-01"), { start: "2026-12-08", end: null }, "on until switched off");
    eq(s.endHoliday(), { removed: true });
    eq(s.get().holidays, []);
  });

  test("ending a holiday that started earlier keeps it (until yesterday), so chores still skip those days", () => {
    clock = new Date(2026, 11, 8, 12, 0);
    const s = newStore();
    s.startHoliday({ start: "2026-12-01" });
    eq(s.endHoliday(), { removed: false });
    eq(s.get().holidays, [{ start: "2026-12-01", end: "2026-12-07" }]);
    eq(P.holidayOn(s.get().holidays, "2026-12-08"), null, "today is a normal day again");
  });

  test("end date: can be set, changed and cleared; bad dates are refused and nothing changes", () => {
    clock = new Date(2026, 11, 8, 12, 0);
    const s = newStore();
    throws(() => s.startHoliday({ start: "2026-12-10", end: "2026-12-09" }), "before it starts");
    throws(() => s.startHoliday({ start: "2026-12-01", end: "2026-12-05" }), "already over");
    throws(() => s.startHoliday({ start: "nope" }), "first day");
    eq(s.get().holidays, []);
    s.startHoliday({ start: "2026-12-20", end: "2027-01-03" });
    throws(() => s.startHoliday({ start: "2027-02-01" }), "already on or planned");
    s.setHolidayEnd("2027-01-06");
    eq(s.get().holidays[0].end, "2027-01-06");
    throws(() => s.setHolidayEnd("2026-12-19"), "before it starts");
    throws(() => s.setHolidayEnd("2026-12-01"), "past");
    s.setHolidayEnd("");
    eq(s.get().holidays[0].end, null);
    eq(s.endHoliday(), { removed: true }, "a planned holiday that hasn't started is just removed");
  });

  test("version 4 data is upgraded (holidays added, old copy backed up); broken holidays are refused", () => {
    const old = P.defaultData();
    old.schemaVersion = 4;
    delete old.holidays;
    const st = fakeStorage({ "planner.data": JSON.stringify(old) });
    const s = newStore(st);
    eq([s.get().schemaVersion, s.get().holidays], [P.SCHEMA_VERSION, []]);
    ok(st.keys().includes("planner.backup.v4"));
    ok(P.validateData(onHoliday(P.defaultData(), "2026-12-10", "2026-12-01")).some((e) => e.includes("end is before start")));
    const d = P.defaultData();
    d.holidays = [{ start: "2026-12-01", end: null }, { start: "2027-01-01", end: "2027-01-02" }];
    ok(P.validateData(d).some((e) => e.includes("overlap")));
  });

  test("holidays survive a backup and restore", () => {
    const s = newStore();
    s.startHoliday({ start: "2026-12-20", end: "2027-01-03" });
    const s2 = newStore();
    const res = s2.checkImport(s.exportJSON());
    ok(res.ok, res.errors.join("; "));
    s2.applyImport(res);
    eq(s2.get().holidays, [{ start: "2026-12-20", end: "2027-01-03" }]);
  });

  // ----- the plan -----
  test("on a holiday day: no chores, no study blocks; training is still suggested", () => {
    const d = onHoliday(P.defaultData(), "2026-12-05", "2026-12-12");
    const plan = L.planDay(d, "2026-12-08", {});
    eq(plan.chores.chores, []);
    eq(plan.study.blocks, []);
    ok(plan.chores.reason.includes("Holiday"));
    ok(plan.study.reason.includes("Holiday"));
    ok(plan.training && plan.training.label, "training still there");
    eq(plan.holiday, { start: "2026-12-05", end: "2026-12-12" });
    const after = L.planDay(d, "2026-12-13", {});
    ok(after.study.blocks.length > 0 && after.chores.chores.length > 0, "back to normal after the end date");
    eq(after.holiday, null);
  });

  test("holiday days don't count toward chores: no pile-up of overdue chores after a holiday", () => {
    const d = onHoliday(P.defaultData(), "2026-12-05", "2026-12-18");   // 14 days away
    const hoover = d.chores.find((c) => c.id === "hoovering");           // every 5–7 days
    hoover.lastDone = "2026-12-03";
    eq(L.choreStatus(hoover, "2026-12-19", d.holidays).daysSince, 2, "16 calendar days, 14 of them holiday");
    eq(L.choreStatus(hoover, "2026-12-19", d.holidays).status, "not-due");
    eq(L.choreStatus(hoover, "2026-12-19", []).status, "overdue", "without the holiday it would be overdue");
    hoover.lastDone = "2026-12-10";                                       // done on day 6 of the holiday
    eq(L.choreStatus(hoover, "2026-12-19", d.holidays).daysSince, 1, "11th–18th were holiday, so only the 19th counts");
  });

  // ----- notifications and widget -----
  test("holiday: no study nudge, no chores/study/training in the morning summary, no exam line on the widget", () => {
    const d = onHoliday(P.defaultData(), "2026-12-08", null);
    const r = N.buildEvents(d, { nowMs: at("2026-12-08", "07:00"), config: CFG });
    ok(!r.events.some((e) => e.kind === "study"), "no study nudge");
    ok(!r.events.some((e) => e.kind === "digest"), "nothing to summarise, so no summary");
    eq(r.exam, null);
    const normal = N.buildEvents(P.defaultData(), { nowMs: at("2026-12-08", "07:00"), config: CFG });
    ok(normal.events.some((e) => e.kind === "study") && normal.exam, "normal days unchanged");
  });

  test("holiday: reminders still ring and are in the morning summary; carried-over ones too", () => {
    const d = onHoliday(P.defaultData(), "2026-12-08", null);
    d.reminders.push(rem("a", "Dentist", "2026-12-08", { time: "15:00" }), rem("b", "Pay rent", "2026-12-07", { carryOver: true, hourly: false }));
    const r = N.buildEvents(d, { nowMs: at("2026-12-08", "07:00"), config: CFG });
    ok(r.events.some((e) => e.id === "rem:a:2026-12-08"), "timed reminder");
    ok(r.events.some((e) => e.id === "rem:b:2026-12-08"), "carried over");
    const digest = r.events.find((e) => e.id === "digest:2026-12-08");
    eq(digest.body, "2 reminders");
  });

  test("holiday: all-day reminders nag every 3 hours instead of every hour", () => {
    const d = onHoliday(P.defaultData(), "2026-12-08", "2026-12-08");   // only today is holiday
    d.reminders.push(rem("c", "Call mum", "2026-12-08", { endDate: "2026-12-09" }));
    const nags = N.buildEvents(d, { nowMs: at("2026-12-08", "07:00"), config: CFG }).events.filter((e) => e.kind === "nag");
    const hours = (day) => nags.filter((e) => e.id.includes(day)).map((e) => new Date(e.at).getHours());
    eq(hours("2026-12-08"), [11, 14, 17, 20], "holiday: 08:00 + every 3 h until 22:00");
    eq(hours("2026-12-09").length, 14, "normal day after: every hour 09–22");
  });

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
      .then(({ passed, failed }) => {
        console.log("\n" + passed + " passed, " + failed + " failed");
        process.exitCode = failed ? 1 : 0;
      });
  } else {
    window.runHolidayTests = run;
  }
})();
