// Daily Planner: calendar helpers. Pure functions (no screen, no clock).
//
// The Calendar screen and the day picker on Today use these to answer:
//   - what does the month grid look like (which dates, which have something on them)?
//   - what happened on a past day (everything logged for that date)?
//   - is a day in the past, today, or in the future?
//
// Past days are edited with the same store functions as today (they all take a date),
// and today's plan reads the logs, so a log added or removed for an earlier day moves
// today's training suggestion, cardio count and chore due dates by itself.
//
// Works in the browser (as window.PlannerCalendar) and in Node (for tests).
"use strict";

(function (root) {
  const isNode = typeof module !== "undefined" && module.exports;
  const L = isNode ? require("./plan.js") : root.PlannerLogic;
  const P = isNode ? require("./store.js") : root.PlannerData;

  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const WEEKDAYS_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const WEEKDAYS_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

  const pad = (n) => String(n).padStart(2, "0");
  const dateStr = (y, m0, d) => y + "-" + pad(m0 + 1) + "-" + pad(d);

  // "past" | "today" | "future"
  function dayKind(date, today) {
    return date < today ? "past" : date > today ? "future" : "today";
  }

  // "2026-12" for a date.
  const monthOf = (date) => date.slice(0, 7);
  // First day of the month before / after.
  function shiftMonth(month, n) {
    const [y, m] = month.split("-").map(Number);
    const t = y * 12 + (m - 1) + n;
    return Math.floor(t / 12) + "-" + pad((t % 12) + 1);
  }
  const monthTitle = (month) => MONTHS[Number(month.slice(5, 7)) - 1] + " " + month.slice(0, 4);

  // The month as weeks (Monday first). Each cell: { date, inMonth }.
  function monthGrid(month) {
    const first = month + "-01";
    const start = L.weekStart(first);
    const [y, m] = month.split("-").map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const last = dateStr(y, m - 1, daysInMonth);
    const weeks = [];
    let d = start;
    while (d <= last) {
      const week = [];
      for (let i = 0; i < 7; i++) { week.push({ date: d, inMonth: monthOf(d) === month }); d = L.addDays(d, 1); }
      weeks.push(week);
    }
    return weeks;
  }

  // "Today", "Yesterday", "Tomorrow", else the weekday.
  function relativeLabel(date, today) {
    const n = L.daysBetween(today, date);
    if (n === 0) return "Today";
    if (n === -1) return "Yesterday";
    if (n === 1) return "Tomorrow";
    return WEEKDAYS_LONG[(new Date(Date.UTC(...date.split("-").map((x, i) => (i === 1 ? Number(x) - 1 : Number(x))))).getUTCDay() + 6) % 7];
  }
  // "Wednesday 9 December 2026"
  function longDate(date) {
    const [y, m, d] = date.split("-").map(Number);
    const wd = WEEKDAYS_LONG[(new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7];
    return wd + " " + d + " " + MONTHS[m - 1] + " " + y;
  }

  // Everything saved for one date.
  function dayLog(data, date) {
    const nameOf = {};
    for (const s of data.subjects) nameOf[s.id] = s.name;
    const choreName = {};
    for (const c of data.chores) choreName[c.id] = c.name;
    const study = data.studySessions.filter((s) => s.date === date)
      .map((s) => ({ id: s.id, subjectId: s.subjectId, subjectName: nameOf[s.subjectId] || s.subjectId, minutes: s.minutes }));
    const chores = (data.choreLog || []).filter((l) => l.date === date)
      .map((l) => ({ id: l.id, choreId: l.choreId, name: choreName[l.choreId] || l.choreId }));
    return {
      date,
      training: data.training.filter((t) => t.date === date),
      study,
      studyMinutes: study.reduce((a, s) => a + s.minutes, 0),
      chores,
      metrics: data.metrics[date] || null,
      holiday: P.holidayOn(data.holidays, date),
      reminders: data.reminders.filter((r) => P.reminderOccursOn(r, date))
        .map((r) => ({ id: r.id, name: r.name, time: r.time, done: (r.doneDates || []).includes(date) })),
    };
  }

  // Small markers for the month grid: which kinds of things are on each date.
  function dayMarks(data, dates) {
    const sets = {
      training: new Set(data.training.map((t) => t.date)),
      study: new Set(data.studySessions.map((s) => s.date)),
      chores: new Set((data.choreLog || []).map((l) => l.date)),
    };
    const out = {};
    for (const date of dates) {
      out[date] = {
        training: sets.training.has(date),
        study: sets.study.has(date),
        chores: sets.chores.has(date),
        reminders: data.reminders.some((r) => P.reminderOccursOn(r, date)),
        holiday: !!P.holidayOn(data.holidays, date),
      };
    }
    return out;
  }

  const api = { dayKind, monthOf, shiftMonth, monthTitle, monthGrid, relativeLabel, longDate, dayLog, dayMarks, WEEKDAYS_SHORT };
  if (isNode) module.exports = api;
  else root.PlannerCalendar = api;
})(typeof window !== "undefined" ? window : globalThis);
