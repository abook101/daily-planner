// Tests for the calendar: the month grid and day log (calendar.js), fixing earlier days
// (store.js), and that fixes move today's plan (plan.js).
//
//   - Browser: http://localhost:8000/tests/
//   - Node:    node tests/calendar.test.js
"use strict";

(function () {
  const isNode = typeof module !== "undefined" && module.exports;
  const P = isNode ? require("../js/store.js") : window.PlannerData;
  const L = isNode ? require("../js/plan.js") : window.PlannerLogic;
  const C = isNode ? require("../js/calendar.js") : window.PlannerCalendar;

  function fakeStorage(initial) {
    const m = new Map(Object.entries(initial || {}));
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), keys: () => [...m.keys()] };
  }
  // "Today" is Thursday 10 Dec 2026.
  const TODAY = "2026-12-10", YESTERDAY = "2026-12-09";
  const newStore = () => P.createStore(fakeStorage(), { now: () => new Date(2026, 11, 10, 12, 0) });

  const tests = [];
  const test = (name, fn) => tests.push([name, fn]);
  function eq(a, b, msg) {
    const A = JSON.stringify(a), B = JSON.stringify(b);
    if (A !== B) throw new Error((msg || "not equal") + ": got " + A + ", expected " + B);
  }
  function ok(x, msg) { if (!x) throw new Error(msg || "expected true"); }

  // ----- calendar helpers -----
  test("dayKind and labels", () => {
    eq([C.dayKind(YESTERDAY, TODAY), C.dayKind(TODAY, TODAY), C.dayKind("2026-12-11", TODAY)], ["past", "today", "future"]);
    eq([C.relativeLabel(TODAY, TODAY), C.relativeLabel(YESTERDAY, TODAY), C.relativeLabel("2026-12-11", TODAY), C.relativeLabel("2026-12-13", TODAY)], ["Today", "Yesterday", "Tomorrow", "Sunday"]);
    eq(C.longDate(TODAY), "Thursday 10 December 2026");
  });

  test("month grid starts on Monday and covers the whole month", () => {
    const w = C.monthGrid("2026-12");
    eq([w.length, w[0][0].date, w[0][0].inMonth, w[0][1].date, w[4][6].date], [5, "2026-11-30", false, "2026-12-01", "2027-01-03"]);
    ok(w.every((wk) => wk.length === 7));
    eq(C.monthGrid("2027-02").length, 4, "Feb 2027 starts on a Monday: 4 weeks");
    eq([C.shiftMonth("2026-01", -1), C.shiftMonth("2026-12", 1), C.monthTitle("2026-12")], ["2025-12", "2027-01", "December 2026"]);
  });

  test("dayLog collects what was logged for a date", () => {
    const s = newStore();
    s.addGym({ groups: ["push"], date: YESTERDAY });
    s.addStudySession({ subjectId: "maths1", minutes: 45, date: YESTERDAY });
    s.addStudySession({ subjectId: "statics", minutes: 30, date: YESTERDAY });
    s.markChoreDone("dishes", YESTERDAY);
    s.addReminder({ name: "Call", startDate: YESTERDAY });
    const log = C.dayLog(s.get(), YESTERDAY);
    eq([log.training.length, log.studyMinutes, log.chores.map((c) => c.name), log.reminders.map((r) => r.name)], [1, 75, ["Dishes"], ["Call"]]);
    eq(C.dayLog(s.get(), TODAY).training.length, 0);
  });

  test("dayMarks flags days with something on them", () => {
    const s = newStore();
    s.addRun({ date: YESTERDAY });
    const m = C.dayMarks(s.get(), [YESTERDAY, TODAY]);
    eq([m[YESTERDAY].training, m[TODAY].training, m[YESTERDAY].study], [true, false, false]);
  });

  // ----- fixing earlier days feeds today's plan -----
  const planToday = (s) => L.planDay(s.get(), TODAY, {});

  test("a workout added for yesterday changes today's recommended gym focus", () => {
    const s = newStore();
    const before = planToday(s).training;
    eq(before.type, "gym");
    s.addGym({ groups: ["push", "pull"], date: YESTERDAY });
    s.addGym({ groups: ["push"], date: "2026-12-08" });
    const after = planToday(s).training;
    ok(!after.focus.includes("push"), "push is done twice, so not today: " + after.focus);
    ok(after.focus.includes("legs") || after.focus.includes("pull"));
    eq(L.weeklyProgress(s.get().training, TODAY, s.get().settings).groups.push, 2);
  });

  test("removing that workout puts the recommendation back", () => {
    const s = newStore();
    const before = planToday(s).training.focus;
    const t = s.addGym({ groups: ["push", "pull"], date: YESTERDAY });
    ok(JSON.stringify(planToday(s).training.focus) !== JSON.stringify(before));
    s.deleteTraining(t.id);
    eq(planToday(s).training.focus, before);
  });

  test("a football game logged for yesterday counts toward this week's cardio", () => {
    const s = newStore();
    eq(L.weeklyProgress(s.get().training, TODAY, s.get().settings).cardio, 0);
    const t = s.addFootball({ date: YESTERDAY });
    eq(L.weeklyProgress(s.get().training, TODAY, s.get().settings).cardio, 1);
    s.deleteTraining(t.id);
    eq(L.weeklyProgress(s.get().training, TODAY, s.get().settings).cardio, 0);
  });

  test("a chore logged for an earlier day resets its due date; removing it brings it back", () => {
    const s = newStore();
    s.markChoreDone("hoovering", "2026-12-01");
    const status = () => L.choreStatus(s.get().chores.find((c) => c.id === "hoovering"), TODAY, []);
    eq(status().daysSince, 9);
    s.markChoreDone("hoovering", "2026-12-08");   // forgot to log it on Tuesday
    eq([s.get().chores.find((c) => c.id === "hoovering").lastDone, status().daysSince], ["2026-12-08", 2]);
    s.unmarkChoreDone("hoovering", "2026-12-08");
    eq([s.get().chores.find((c) => c.id === "hoovering").lastDone, status().daysSince], ["2026-12-01", 9]);
    s.unmarkChoreDone("hoovering", "2026-12-01");
    eq(s.get().chores.find((c) => c.id === "hoovering").lastDone, null);
  });

  test("logging an older day for a chore never makes it look less recently done", () => {
    const s = newStore();
    s.markChoreDone("hoovering", "2026-12-08");
    s.markChoreDone("hoovering", "2026-12-02");
    eq(s.get().chores.find((c) => c.id === "hoovering").lastDone, "2026-12-08");
    s.unmarkChoreDone("hoovering", "2026-12-02");
    eq(s.get().chores.find((c) => c.id === "hoovering").lastDone, "2026-12-08", "removing an older log changes nothing");
  });

  test("marking the same chore twice on one day keeps one log", () => {
    const s = newStore();
    s.markChoreDone("dishes", YESTERDAY); s.markChoreDone("dishes", YESTERDAY);
    eq(s.get().choreLog.length, 1);
  });

  test("study logged for an earlier day counts as recent study, and removes cleanly", () => {
    const s = newStore();
    const before = L.studyScores(s.get(), TODAY).map((e) => e.recentMinutes);
    const x = s.addStudySession({ subjectId: "maths1", minutes: 90, date: YESTERDAY });
    eq(L.studyScores(s.get(), TODAY).find((e) => e.subjectId === "maths1").recentMinutes, 90);
    s.deleteStudySession(x.id);
    eq(L.studyScores(s.get(), TODAY).map((e) => e.recentMinutes), before);
  });

  test("reminder Done on an earlier day can be taken back; deleting a reminder removes it", () => {
    const s = newStore();
    const r = s.addReminder({ name: "Pay rent", startDate: YESTERDAY });
    s.setReminderDone(r.id, YESTERDAY, true);
    eq(P.reminderState(s.get().reminders[0], YESTERDAY), "done");
    s.setReminderDone(r.id, YESTERDAY, false);
    eq(P.reminderState(s.get().reminders[0], YESTERDAY), "open");
    s.removeReminder(r.id);
    eq(s.get().reminders.length, 0);
  });

  test("future days make a preview plan without changing anything", () => {
    const s = newStore();
    const snap = JSON.stringify(s.get());
    const p = L.planDay(s.get(), "2026-12-12", {});
    ok(p.study.blocks.length === 2 && p.training.label);
    eq(JSON.stringify(s.get()), snap);
  });

  // ----- upgrading old data -----
  test("data from before the chore log gets one entry per chore's last-done day", () => {
    const s = newStore();
    s.markChoreDone("laundry", "2026-12-03");
    const old = JSON.parse(JSON.stringify(s.get()));
    delete old.choreLog; old.schemaVersion = 6;
    const m = P.migrate(old);
    eq([m.schemaVersion, m.choreLog.map((l) => [l.choreId, l.date])], [P.SCHEMA_VERSION, [["laundry", "2026-12-03"]]]);
    eq(P.validateData(m), []);
  });

  test("a chore log entry for an unknown chore is refused", () => {
    const d = newStore().get();
    d.choreLog = [{ id: "x", choreId: "nope", date: YESTERDAY }];
    ok(P.validateData(d).length > 0);
  });

  test("removing a chore removes its log entries", () => {
    const s = newStore();
    s.markChoreDone("laundry", YESTERDAY);
    s.removeChore("laundry");
    eq(s.get().choreLog, []);
  });

  async function run_(log) {
    let passed = 0, failed = 0;
    for (const [name, fn] of tests) {
      try { await fn(); passed++; log(true, name); }
      catch (e) { failed++; log(false, name, e.message); }
    }
    return { passed, failed };
  }

  if (isNode) {
    run_((good, name, err) => console.log((good ? "  PASS " : "  FAIL ") + name + (err ? "\n       " + err : "")))
      .then(({ passed, failed }) => {
        console.log("\n" + passed + " passed, " + failed + " failed");
        process.exitCode = failed ? 1 : 0;
      });
  } else {
    window.runCalendarTests = run_;
  }
})();
