// Daily Planner: data layer.
//
// Everything the app remembers lives in ONE JSON document saved in the
// browser's localStorage under the key "planner.data". Keeping it in one
// place means a save is all-or-nothing: we never end up with half the data
// updated and half not.
//
// Safety rules this file follows:
//   1. Validate before saving. If the new data is broken, nothing is written.
//   2. Keep the previous good copy ("planner.data.prev") on every save.
//   3. If the saved data can't be read (corrupt JSON), keep the broken text
//      aside instead of deleting it, and fall back to the previous good copy.
//   4. Every document has a schemaVersion. When a future step changes the
//      shape of the data, a migration upgrades old data, and a full backup is
//      saved first ("planner.backup.v<old version>").
//
// Works in the browser (as window.PlannerData) and in Node (for tests).
"use strict";

(function (root) {
  const SCHEMA_VERSION = 7; // 7 = chore log: which day each chore was done, so a day can be fixed later (10 Dec 2026),
  // 2 = reminders added, 3 = reminders can be marked done / carried over / nagged hourly (27 Nov 2026), 4 = weekly reminders (29 Nov 2026), 5 = holiday mode (8 Dec 2026), 6 = other sports in training (8 Dec 2026)
  const KEY = "planner.data";
  const KEY_PREV = "planner.data.prev";
  const KEY_BEFORE_IMPORT = "planner.backup.before-import";
  const APP_ID = "daily-planner";
  const STUDY_BLOCK_MIN = 45; // default only; the real one is settings.studyBlockMin

  const GROUPS = ["push", "pull", "legs"];
  const TRAINING_TYPES = ["gym", "run", "football", "sport"];
  // Other sports: average heart-rate zone 3-5 counts as hard cardio (like football),
  // zone 1-2 as light cardio (like a zone 2 run).
  const SPORT_HARD_FROM_ZONE = 3;
  const sportIntensity = (zone) => (zone >= SPORT_HARD_FROM_ZONE ? "hard" : "light");
  const METRIC_SOURCES = ["manual", "whoop"];

  // ---------- small helpers ----------

  function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  // Dates are stored as "YYYY-MM-DD" in local time (no time zones to worry about).
  function toDateStr(d) {
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  // The planner day a moment belongs to. Before `dayStart` ("HH:MM", default 05:00)
  // it is still the previous day, so a late night doesn't start tomorrow early.
  function dayOf(date, dayStart) {
    const m = /^(\d{2}):(\d{2})$/.exec(dayStart || DEFAULT_SETTINGS.dayStart) || /^(\d{2}):(\d{2})$/.exec(DEFAULT_SETTINGS.dayStart);
    return toDateStr(new Date(date.getTime() - (Number(m[1]) * 60 + Number(m[2])) * 60000));
  }

  function isDateStr(s) {
    if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, m, d] = s.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }

  const isNum = (x) => typeof x === "number" && Number.isFinite(x);
  const isInt = (x) => Number.isInteger(x);
  const isText = (x) => typeof x === "string" && x.trim().length > 0;
  const clone = (x) => JSON.parse(JSON.stringify(x));

  // ---------- default data (first run) ----------

  // Exam dates are not final yet. These are placeholders spread over
  // 21 Jan – 7 Feb 2027 and can be edited on the Settings screen.
  const DEFAULT_SUBJECTS = [
    ["maths1", "Maths for Engineering 1", "2027-01-21"],
    ["mechdesign", "Basics of Mechanical Design", "2027-01-25"],
    ["electrical", "Basics of Electrical Engineering", "2027-01-28"],
    ["statics", "Statics", "2027-02-01"],
    ["energy", "Energy Systems & Energy Economics", "2027-02-04"],
    ["programming", "Programming for Renewable Energy", "2027-02-07"],
  ];

  // Weekly targets and study block length, editable on the Settings screen.
  // Data saved before step 5 has no "settings" yet; it then uses these.
  const DEFAULT_SETTINGS = {
    studyBlockMin: 45,          // length of one study block
    gymMin: 3, gymMax: 4,       // gym sessions per week (Mon–Sun)
    push: 2, pull: 2, legs: 1,  // sessions per muscle group per week
    runs: 2,                    // runs per week (football and other sports count too)
    dayStart: "05:00",          // the day changes at this time: before it still counts as the previous day
  };
  const NAME_MAX = 60;

  // Reminders (Reminders screen): limits for what you can type.
  const REMINDER_NAME_MAX = 100;
  const REMINDER_DESC_MAX = 1000;
  const REMINDER_PLACE_MAX = 100;

  const DEFAULT_CHORES = [
    ["hoovering", "Hoovering", 5, 7],
    ["mopping", "Mopping", 10, 14],
    ["sheets", "Bed sheets", 7, 10],
    ["laundry", "Laundry", 6, 8],
    ["dishes", "Dishes", 1, 1],
    ["groceries", "Groceries", 3, 5],
  ];

  function defaultData() {
    return {
      schemaVersion: SCHEMA_VERSION,
      subjects: DEFAULT_SUBJECTS.map(([id, name, examDate]) => ({
        id, name, examDate, examDateConfirmed: false,
      })),
      studySessions: [],
      chores: DEFAULT_CHORES.map(([id, name, minDays, maxDays]) => ({
        id, name, minDays, maxDays, lastDone: null,
      })),
      training: [],
      metrics: {},   // { "2026-11-25": { recovery, hrv, rhr, source, sleepHours?, sleepPerf? } }
      checkoffs: {}, // { "2026-11-25": ["chore:dishes", "study:maths1:1"] }
      settings: clone(DEFAULT_SETTINGS),
      choreLog: [],  // [{ id, choreId, date }]: every day a chore was marked done (chore.lastDone = latest)
      reminders: [], // [{ id, name, startDate, endDate, time, description, location, doneDates, carryOver, hourly, weekly }]
      holidays: [],  // [{ start: "2026-12-20", end: "2027-01-03" | null (= until switched off) }]
    };
  }

  // ---------- validation ----------
  // Each validator returns a list of problems (empty list = valid).

  function validateSubject(s, where) {
    const e = [];
    if (!s || typeof s !== "object") return [where + ": not an object"];
    if (!isText(s.id)) e.push(where + ": missing id");
    if (!isText(s.name)) e.push(where + ": missing name");
    else if (s.name.length > NAME_MAX) e.push(where + ": name is longer than " + NAME_MAX + " characters");
    if (s.examDate !== null && !isDateStr(s.examDate)) e.push(where + ": bad examDate");
    if (typeof s.examDateConfirmed !== "boolean") e.push(where + ": examDateConfirmed must be true/false");
    return e;
  }

  function validateStudySession(s, where, subjectIds) {
    const e = [];
    if (!s || typeof s !== "object") return [where + ": not an object"];
    if (!isText(s.id)) e.push(where + ": missing id");
    if (!subjectIds.has(s.subjectId)) e.push(where + ": unknown subject '" + s.subjectId + "'");
    if (!isInt(s.minutes) || s.minutes < 1 || s.minutes > 600) e.push(where + ": minutes must be 1–600");
    if (!isDateStr(s.date)) e.push(where + ": bad date");
    return e;
  }

  function validateChore(c, where) {
    const e = [];
    if (!c || typeof c !== "object") return [where + ": not an object"];
    if (!isText(c.id)) e.push(where + ": missing id");
    if (!isText(c.name)) e.push(where + ": missing name");
    else if (c.name.length > NAME_MAX) e.push(where + ": name is longer than " + NAME_MAX + " characters");
    if (!isInt(c.minDays) || c.minDays < 1) e.push(where + ": minDays must be a whole number ≥ 1");
    if (!isInt(c.maxDays) || c.maxDays < c.minDays) e.push(where + ": maxDays must be ≥ minDays");
    if (c.lastDone !== null && !isDateStr(c.lastDone)) e.push(where + ": bad lastDone");
    return e;
  }

  function validateTraining(t, where) {
    const e = [];
    if (!t || typeof t !== "object") return [where + ": not an object"];
    if (!isText(t.id)) e.push(where + ": missing id");
    if (!isDateStr(t.date)) e.push(where + ": bad date");
    if (!TRAINING_TYPES.includes(t.type)) return e.concat(where + ": type must be gym, run, football or sport");
    if (t.durationMin !== null && (!isNum(t.durationMin) || t.durationMin <= 0 || t.durationMin > 600)) {
      e.push(where + ": durationMin must be 1–600 or empty");
    }
    if (t.type === "gym") {
      if (!Array.isArray(t.groups) || t.groups.length === 0) e.push(where + ": gym needs at least one of push/pull/legs");
      else if (!t.groups.every((g) => GROUPS.includes(g))) e.push(where + ": groups must be push/pull/legs");
      else if (new Set(t.groups).size !== t.groups.length) e.push(where + ": duplicate group");
      if (t.sets !== null) {
        if (typeof t.sets !== "object") e.push(where + ": sets must be an object or empty");
        else for (const [g, n] of Object.entries(t.sets)) {
          if (!Array.isArray(t.groups) || !t.groups.includes(g)) e.push(where + ": sets for '" + g + "' which isn't in groups");
          if (!isInt(n) || n < 1 || n > 100) e.push(where + ": sets for '" + g + "' must be 1–100");
        }
      }
    }
    if (t.type === "sport") {
      if (!isText(t.name) || t.name.length > 40) e.push(where + ": sport needs a name (up to 40 characters)");
      if (!isInt(t.hrZone) || t.hrZone < 1 || t.hrZone > 5) e.push(where + ": hrZone must be 1–5");
    }
    if (t.type === "run") {
      if (t.distanceKm !== null && (!isNum(t.distanceKm) || t.distanceKm <= 0 || t.distanceKm > 100)) {
        e.push(where + ": distanceKm must be between 0 and 100");
      }
    }
    return e;
  }

  function validateMetric(m, where) {
    const e = [];
    if (!m || typeof m !== "object") return [where + ": not an object"];
    if (!METRIC_SOURCES.includes(m.source)) e.push(where + ": source must be manual or whoop");
    if (m.recovery !== null && (!isNum(m.recovery) || m.recovery < 0 || m.recovery > 100)) e.push(where + ": recovery must be 0–100");
    if (m.hrv !== null && (!isNum(m.hrv) || m.hrv <= 0 || m.hrv > 300)) e.push(where + ": HRV must be 1–300 ms");
    if (m.rhr !== null && (!isNum(m.rhr) || m.rhr < 25 || m.rhr > 150)) e.push(where + ": resting HR must be 25–150 bpm");
    if (m.recovery === null && m.hrv === null && m.rhr === null) e.push(where + ": needs at least one value");
    // Optional, only sent by the Whoop sync (step 6). Missing = not known.
    if (m.sleepHours !== undefined && m.sleepHours !== null && (!isNum(m.sleepHours) || m.sleepHours < 0 || m.sleepHours > 24)) e.push(where + ": sleep must be 0–24 hours");
    if (m.sleepPerf !== undefined && m.sleepPerf !== null && (!isNum(m.sleepPerf) || m.sleepPerf < 0 || m.sleepPerf > 100)) e.push(where + ": sleep performance must be 0–100");
    return e;
  }

  const isTimeStr = (t) => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);

  // A reminder: name + start date are required. endDate/time are null when
  // not set; description/location are "" when not set.
  function validateReminder(r, where) {
    const e = [];
    if (!r || typeof r !== "object") return [where + ": not an object"];
    if (!isText(r.id)) e.push(where + ": missing id");
    if (!isText(r.name)) e.push(where + ": missing name");
    else if (r.name.length > REMINDER_NAME_MAX) e.push(where + ": name is longer than " + REMINDER_NAME_MAX + " characters");
    if (!isDateStr(r.startDate)) e.push(where + ": bad startDate");
    if (r.endDate !== null && !isDateStr(r.endDate)) e.push(where + ": bad endDate");
    else if (r.endDate !== null && isDateStr(r.startDate) && r.endDate < r.startDate) e.push(where + ": endDate is before startDate");
    if (r.time !== null && !isTimeStr(r.time)) e.push(where + ": bad time");
    if (typeof r.description !== "string" || r.description.length > REMINDER_DESC_MAX) e.push(where + ": description must be text up to " + REMINDER_DESC_MAX + " characters");
    if (typeof r.location !== "string" || r.location.length > REMINDER_PLACE_MAX) e.push(where + ": location must be text up to " + REMINDER_PLACE_MAX + " characters");
    if (!Array.isArray(r.doneDates) || r.doneDates.some((x) => !isDateStr(x))) e.push(where + ": doneDates must be a list of dates");
    if (typeof r.carryOver !== "boolean") e.push(where + ": carryOver must be true/false");
    if (typeof r.hourly !== "boolean") e.push(where + ": hourly must be true/false");
    if (r.weekly !== null && (!isInt(r.weekly) || r.weekly < 0 || r.weekly > 6)) e.push(where + ": weekly must be empty or a weekday 0–6 (0 = Sunday)");
    return e;
  }

  // ----- weekly reminders -----
  // r.weekly is null (no repeat) or the weekday it repeats on: 0 = Sunday ... 6 = Saturday
  // (like JavaScript's getDay). A weekly reminder happens on that weekday every week,
  // from its start date on, until its end date ("repeat until") if it has one.
  const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const isWeekly = (r) => isInt(r.weekly);
  function weekdayOf(dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    return new Date(y, m - 1, d).getDay();
  }
  function shiftDays(dateStr, n) {
    const [y, m, d] = dateStr.split("-").map(Number);
    return toDateStr(new Date(y, m - 1, d + n));
  }

  // Is the reminder due on this day?
  function reminderOccursOn(r, day) {
    if (!isWeekly(r)) return r.startDate <= day && day <= (r.endDate || r.startDate);
    return r.startDate <= day && (!r.endDate || day <= r.endDate) && weekdayOf(day) === r.weekly;
  }
  // First day on or after `day` the reminder is due, or null if never again.
  function nextOccurrence(r, day) {
    if (!isWeekly(r)) return r.startDate >= day ? r.startDate : (reminderOccursOn(r, day) ? day : null);
    const from = r.startDate > day ? r.startDate : day;
    const next = shiftDays(from, (r.weekly - weekdayOf(from) + 7) % 7);
    return r.endDate && next > r.endDate ? null : next;
  }
  // Last day before `day` the reminder was due, or null.
  function prevOccurrence(r, day) {
    const last = r.endDate || r.startDate;
    if (!isWeekly(r)) return last < day ? last : null;
    let from = shiftDays(day, -1);
    if (r.endDate && r.endDate < from) from = r.endDate;
    const prev = shiftDays(from, -((weekdayOf(from) - r.weekly + 7) % 7));
    return prev >= r.startDate ? prev : null;
  }

  // Where a reminder stands on a day:
  //   "open"    scheduled for that day (start..end) and not marked done that day
  //   "carried" its last day is over, it has "carry over" on, and nobody marked it
  //             done on its last day or later: it comes back every day until done
  //   "done"    scheduled for that day and marked done that day
  //   null      not active that day (before it starts, or finished)
  // Weekly reminders: each week's day counts on its own, and with carry over an
  // unfinished week comes back every day until done (or until the next week's day).
  function reminderState(r, day) {
    const done = r.doneDates || [];
    if (reminderOccursOn(r, day)) return done.includes(day) ? "done" : "open";
    return reminderCarriedFrom(r, day) ? "carried" : null;
  }
  // The day a carried-over reminder is carried over from (or null if it isn't carried on `day`).
  function reminderCarriedFrom(r, day) {
    if (!r.carryOver || reminderOccursOn(r, day)) return null;
    const prev = prevOccurrence(r, day);
    if (!prev || (r.doneDates || []).some((d) => d >= prev)) return null;
    return prev;
  }

  // Splits reminders for a day into today (open or carried over), done (done today),
  // upcoming and past. Sorted by date, then time (no time = all day = first).
  function reminderGroups(reminders, day) {
    const lastDay = (r) => r.endDate || r.startDate;
    const byDate = (a, b) => a.startDate.localeCompare(b.startDate) || (a.time || "").localeCompare(b.time || "") || a.name.localeCompare(b.name);
    const list = (reminders || []).slice().sort(byDate);
    const st = (r) => reminderState(r, day);
    const once = list.filter((r) => !isWeekly(r));
    const weekly = list.filter(isWeekly);
    return {
      today: list.filter((r) => st(r) === "open" || st(r) === "carried"),
      done: list.filter((r) => st(r) === "done"),
      upcoming: once.filter((r) => r.startDate > day),
      // weekly reminders that still have a day to come, next one first (not the ones
      // already listed under today / done today, so each shows once)
      weekly: weekly.filter((r) => nextOccurrence(r, day) && !st(r))
        .sort((a, b) => nextOccurrence(a, day).localeCompare(nextOccurrence(b, day)) || (a.time || "").localeCompare(b.time || "")),
      past: once.filter((r) => lastDay(r) < day && st(r) !== "carried")
        .concat(weekly.filter((r) => !nextOccurrence(r, day) && st(r) !== "carried"))
        .sort((a, b) => lastDay(a).localeCompare(lastDay(b))).reverse(), // most recent first
    };
  }

  // ----- holiday mode -----
  // data.holidays is a list of { start, end } periods (both days included; end null =
  // "until I switch it off"). On a holiday day the plan has no chores and no study,
  // and holiday days don't count toward "days since a chore was done", so chores
  // don't pile up as overdue while you're away. Past holidays are kept for that reason.
  function validateHolidays(list) {
    if (!Array.isArray(list)) return ["holidays must be a list"];
    const e = [];
    list.forEach((p, i) => {
      const where = "holidays[" + i + "]";
      if (!p || typeof p !== "object") { e.push(where + ": not an object"); return; }
      if (!isDateStr(p.start)) e.push(where + ": bad start date");
      if (p.end !== null && !isDateStr(p.end)) e.push(where + ": bad end date");
      else if (p.end !== null && isDateStr(p.start) && p.end < p.start) e.push(where + ": end is before start");
    });
    if (e.length) return e;
    const sorted = list.slice().sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      if (prev.end === null || prev.end >= sorted[i].start) e.push("holidays overlap (" + prev.start + " and " + sorted[i].start + ")");
    }
    return e;
  }
  // The holiday period that includes `day`, or null.
  function holidayOn(holidays, day) {
    return (holidays || []).find((p) => p.start <= day && (p.end === null || day <= p.end)) || null;
  }
  // The holiday that is on now, or else the next one planned (or null).
  function currentHoliday(holidays, day) {
    return holidayOn(holidays, day) ||
      (holidays || []).filter((p) => p.start > day).sort((a, b) => a.start.localeCompare(b.start))[0] || null;
  }
  // How many holiday days lie after `from` up to and including `to`.
  function holidayDaysBetween(holidays, from, to) {
    let n = 0;
    for (const p of holidays || []) {
      const a = p.start > shiftDays(from, 1) ? p.start : shiftDays(from, 1);
      const b = p.end === null || p.end > to ? to : p.end;
      if (a <= b) n += Math.round((Date.UTC(...ymd(b)) - Date.UTC(...ymd(a))) / 86400000) + 1;
    }
    return n;
  }
  function ymd(s) { const [y, m, d] = s.split("-").map(Number); return [y, m - 1, d]; }

  // Settings errors are written for people, because they show up on the
  // Settings screen as they are.
  function validateSettings(s) {
    if (!s || typeof s !== "object" || Array.isArray(s)) return ["settings must be an object"];
    const e = [];
    const whole = (k, lo, hi, label) => {
      if (!isInt(s[k]) || s[k] < lo || s[k] > hi) e.push(label + " must be a whole number from " + lo + " to " + hi);
    };
    whole("studyBlockMin", 10, 180, "Study block length (minutes)");
    whole("gymMin", 0, 7, "Gym sessions per week (min)");
    whole("gymMax", 1, 7, "Gym sessions per week (max)");
    whole("push", 0, 7, "Push sessions per week");
    whole("pull", 0, 7, "Pull sessions per week");
    whole("legs", 0, 7, "Legs sessions per week");
    whole("runs", 0, 14, "Runs per week");
    if (s.dayStart !== undefined && (typeof s.dayStart !== "string" || !/^(0\d|1[01]):[0-5]\d$/.test(s.dayStart))) e.push("Day starts at must be a time between 00:00 and 11:59");
    if (e.length) return e;
    if (s.gymMax < s.gymMin) e.push("Gym sessions per week: max (" + s.gymMax + ") can't be less than min (" + s.gymMin + ")");
    for (const g of GROUPS) {
      if (s[g] > s.gymMax) {
        e.push(g[0].toUpperCase() + g.slice(1) + " " + s[g] + "x a week needs at least " + s[g] + " gym sessions, but max is " + s.gymMax);
      }
    }
    return e;
  }

  // Saved settings, with defaults filled in for anything missing.
  function settingsOf(d) {
    return Object.assign({}, DEFAULT_SETTINGS, (d && d.settings) || {});
  }

  function validateData(d) {
    if (!d || typeof d !== "object" || Array.isArray(d)) return ["data is not an object"];
    const e = [];
    if (d.schemaVersion !== SCHEMA_VERSION) e.push("schemaVersion should be " + SCHEMA_VERSION + ", got " + d.schemaVersion);
    for (const k of ["subjects", "studySessions", "chores", "training", "reminders", "holidays"]) {
      if (!Array.isArray(d[k])) e.push(k + " must be a list");
    }
    if (d.choreLog !== undefined && !Array.isArray(d.choreLog)) e.push("choreLog must be a list");
    for (const k of ["metrics", "checkoffs"]) {
      if (!d[k] || typeof d[k] !== "object" || Array.isArray(d[k])) e.push(k + " must be an object");
    }
    if (e.length) return e;

    const uniqueIds = (list, name) => {
      const ids = list.map((x) => x && x.id);
      if (new Set(ids).size !== ids.length) e.push(name + ": duplicate ids");
    };

    d.subjects.forEach((s, i) => e.push(...validateSubject(s, "subjects[" + i + "]")));
    uniqueIds(d.subjects, "subjects");
    const subjectIds = new Set(d.subjects.map((s) => s && s.id));
    d.studySessions.forEach((s, i) => e.push(...validateStudySession(s, "studySessions[" + i + "]", subjectIds)));
    uniqueIds(d.studySessions, "studySessions");
    d.chores.forEach((c, i) => e.push(...validateChore(c, "chores[" + i + "]")));
    uniqueIds(d.chores, "chores");
    const choreIds = new Set(d.chores.map((c) => c && c.id));
    (d.choreLog || []).forEach((l, i) => {
      const w = "choreLog[" + i + "]";
      if (!l || typeof l !== "object") e.push(w + ": not an object");
      else {
        if (!isText(l.id)) e.push(w + ": missing id");
        if (!choreIds.has(l.choreId)) e.push(w + ": unknown chore '" + l.choreId + "'");
        if (!isDateStr(l.date)) e.push(w + ": bad date");
      }
    });
    uniqueIds(d.choreLog || [], "choreLog");
    d.training.forEach((t, i) => e.push(...validateTraining(t, "training[" + i + "]")));
    uniqueIds(d.training, "training");
    d.reminders.forEach((r, i) => e.push(...validateReminder(r, "reminders[" + i + "]")));
    uniqueIds(d.reminders, "reminders");
    for (const [date, m] of Object.entries(d.metrics)) {
      if (!isDateStr(date)) e.push("metrics: bad date key '" + date + "'");
      e.push(...validateMetric(m, "metrics[" + date + "]"));
    }
    for (const [date, list] of Object.entries(d.checkoffs)) {
      if (!isDateStr(date)) e.push("checkoffs: bad date key '" + date + "'");
      if (!Array.isArray(list) || !list.every(isText)) e.push("checkoffs[" + date + "]: must be a list of names");
    }
    e.push(...validateHolidays(d.holidays));
    if (d.settings !== undefined) e.push(...validateSettings(d.settings));
    return e;
  }

  // ---------- migrations ----------
  // MIGRATIONS[n] upgrades data from version n to n+1.
  // Example for the future:  MIGRATIONS[1] = (d) => { d.newThing = []; d.schemaVersion = 2; return d; };
  const MIGRATIONS = {
    1: (d) => { d.reminders = []; d.schemaVersion = 2; return d; }, // reminders added
    2: (d) => { // reminders can be marked done, carried over, nagged hourly
      d.reminders.forEach((r) => { r.doneDates = []; r.carryOver = false; r.hourly = true; });
      d.schemaVersion = 3;
      return d;
    },
    3: (d) => { d.reminders.forEach((r) => { r.weekly = null; }); d.schemaVersion = 4; return d; }, // weekly reminders
    4: (d) => { d.holidays = []; d.schemaVersion = 5; return d; }, // holiday mode
    5: (d) => { d.schemaVersion = 6; return d; }, // other sports: new training type, nothing to convert
    6: (d) => { // chore log: start it with the last day each chore was done
      let n = 0;
      d.choreLog = d.chores.filter((c) => c.lastDone).map((c) => ({ id: "cl-mig-" + (++n), choreId: c.id, date: c.lastDone }));
      d.schemaVersion = 7;
      return d;
    },
  };

  function migrate(d) {
    let data = d;
    while (isInt(data.schemaVersion) && data.schemaVersion < SCHEMA_VERSION) {
      const step = MIGRATIONS[data.schemaVersion];
      if (!step) throw new Error("No migration from version " + data.schemaVersion);
      data = step(clone(data));
    }
    if (data.schemaVersion > SCHEMA_VERSION) {
      throw new Error("This data is from a newer version of the app (v" + data.schemaVersion + "). Update the app first.");
    }
    return data;
  }

  // ---------- the store ----------
  // `storage` is anything with getItem/setItem/removeItem (localStorage, or a fake in tests).

  function createStore(storage, options) {
    const opts = options || {};
    const today = () => dayOf(opts.now ? opts.now() : new Date(), data && data.settings ? data.settings.dayStart : undefined);
    let data = null;
    const warnings = []; // things the app may want to show (e.g. "recovered from backup")

    function tryParse(text) {
      try { return JSON.parse(text); } catch (err) { return undefined; }
    }

    // Read from storage, repairing if needed. Never throws.
    function load() {
      const raw = storage.getItem(KEY);
      if (raw === null) { data = defaultData(); persist(); return data; }

      // Returns usable data from a saved text, or a reason why not.
      function readDoc(text) {
        const parsed = tryParse(text);
        if (parsed === undefined || !parsed || typeof parsed !== "object") return { error: "unreadable JSON" };
        try {
          let doc = parsed;
          let migrated = false;
          if (isInt(doc.schemaVersion) && doc.schemaVersion < SCHEMA_VERSION) {
            storage.setItem("planner.backup.v" + doc.schemaVersion, text); // back up before migrating
            doc = migrate(doc);
            migrated = true;
          }
          const problems = validateData(doc);
          if (problems.length) return { error: problems.slice(0, 3).join("; ") };
          return { doc, migrated };
        } catch (err) {
          return { error: err.message };
        }
      }

      const main = readDoc(raw);
      if (main.doc) {
        data = main.doc;
        if (main.migrated) persist();
        return data;
      }

      // Main copy is broken. Keep the broken text aside (never delete it),
      // then try the previous good copy.
      const corruptKey = "planner.corrupt." + Date.now();
      storage.setItem(corruptKey, raw);
      warnings.push("Saved data was broken (" + main.error + "). Kept it under '" + corruptKey + "'.");

      const prevText = storage.getItem(KEY_PREV);
      const prev = prevText === null ? { error: "no previous copy" } : readDoc(prevText);
      if (prev.doc) {
        data = prev.doc;
        storage.setItem(KEY, JSON.stringify(data)); // write directly: don't push the broken copy into prev
        warnings.push("Restored the previous saved copy (you may have lost the very last change).");
        return data;
      }
      data = defaultData();
      storage.setItem(KEY, JSON.stringify(data));
      warnings.push("No usable copy found (" + prev.error + "). Started fresh.");
      return data;
    }

    function persist() {
      const text = JSON.stringify(data);
      const old = storage.getItem(KEY);
      if (old !== null && old !== text) storage.setItem(KEY_PREV, old);
      storage.setItem(KEY, text);
    }

    // All changes go through here: copy, change the copy, validate, then save.
    // If anything is wrong, the real data is untouched and an error is thrown.
    function update(changeFn) {
      load(); // always start from what is saved (another tab may have changed it)
      const draft = clone(data);
      const result = changeFn(draft);
      const problems = validateData(draft);
      if (problems.length) throw new Error("Not saved: " + problems.join("; "));
      const before = data;
      data = draft;
      try {
        persist();
      } catch (err) {
        data = before; // e.g. storage full
        throw new Error("Not saved, storage error: " + err.message);
      }
      return result;
    }

    function get() { load(); return clone(data); }

    const findById = (list, id, what) => {
      const x = list.find((i) => i.id === id);
      if (!x) throw new Error(what + " '" + id + "' not found");
      return x;
    };

    // ----- subjects -----
    function setExamDate(subjectId, date, confirmed) {
      return update((d) => {
        const s = findById(d.subjects, subjectId, "Subject");
        s.examDate = date;
        if (confirmed !== undefined) s.examDateConfirmed = !!confirmed;
      });
    }

    // ----- study -----
    function addStudySession({ subjectId, minutes, date = today() }) {
      return update((d) => {
        const s = { id: newId(), subjectId, minutes: minutes === undefined ? settingsOf(d).studyBlockMin : minutes, date };
        d.studySessions.push(s);
        return s;
      });
    }
    function deleteStudySession(id) {
      return update((d) => { d.studySessions = d.studySessions.filter((s) => s.id !== id); });
    }
    function studyMinutes(subjectId, fromDate, toDate) {
      return get().studySessions
        .filter((s) => (!subjectId || s.subjectId === subjectId) &&
                       (!fromDate || s.date >= fromDate) && (!toDate || s.date <= toDate))
        .reduce((sum, s) => sum + s.minutes, 0);
    }

    // ----- chores -----
    function markChoreDone(choreId, date = today()) {
      if (!isDateStr(date)) fail("that isn't a real date.");
      return update((d) => {
        const c = findById(d.chores, choreId, "Chore");
        d.choreLog = d.choreLog || [];
        if (!d.choreLog.some((l) => l.choreId === choreId && l.date === date)) d.choreLog.push({ id: newId(), choreId, date });
        // a day in the past never makes the chore look "less recently done"
        if (!c.lastDone || date > c.lastDone) c.lastDone = date;
      });
    }
    // Takes back one "done" (e.g. marked on the wrong day or by accident). The chore's
    // last-done day falls back to the latest day still logged, so due dates move too.
    function unmarkChoreDone(choreId, date) {
      return update((d) => {
        const c = findById(d.chores, choreId, "Chore");
        d.choreLog = (d.choreLog || []).filter((l) => !(l.choreId === choreId && l.date === date));
        if (c.lastDone === date) {
          const rest = d.choreLog.filter((l) => l.choreId === choreId).map((l) => l.date).sort();
          c.lastDone = rest.length ? rest[rest.length - 1] : null;
        }
      });
    }
    function setChoreRange(choreId, minDays, maxDays) {
      return update((d) => {
        const c = findById(d.chores, choreId, "Chore");
        c.minDays = minDays; c.maxDays = maxDays;
      });
    }

    // ----- training -----
    function addGym({ groups, sets = null, durationMin = null, date = today(), notes = "" }) {
      return update((d) => {
        const t = { id: newId(), date, type: "gym", groups, sets, durationMin, notes };
        d.training.push(t);
        return t;
      });
    }
    function addRun({ distanceKm = null, durationMin = null, date = today(), notes = "" }) {
      return update((d) => {
        const t = { id: newId(), date, type: "run", distanceKm, durationMin, notes };
        d.training.push(t);
        return t;
      });
    }
    function addFootball({ durationMin = null, date = today(), notes = "" }) {
      return update((d) => {
        const t = { id: newId(), date, type: "football", durationMin, notes };
        d.training.push(t);
        return t;
      });
    }
    function addSport({ name, hrZone, durationMin = null, date = today(), notes = "" }) {
      return update((d) => {
        const t = { id: newId(), date, type: "sport", name: String(name || "").trim(), hrZone, durationMin, notes };
        d.training.push(t);
        return t;
      });
    }
    function deleteTraining(id) {
      return update((d) => { d.training = d.training.filter((t) => t.id !== id); });
    }

    // ----- daily metrics -----
    // One entry per day; saving again for the same day replaces it.
    // Leave a value out (null) if you don't have it.
    function setMetrics(date, { recovery = null, hrv = null, rhr = null, source = "manual" }) {
      return update((d) => { d.metrics[date] = { recovery, hrv, rhr, source }; });
    }
    function getMetrics(date) { return get().metrics[date] || null; }

    // ----- daily check-offs -----
    function setChecked(date, itemKey, checked) {
      return update((d) => {
        const list = d.checkoffs[date] || [];
        const has = list.includes(itemKey);
        if (checked && !has) list.push(itemKey);
        if (!checked && has) list.splice(list.indexOf(itemKey), 1);
        if (list.length) d.checkoffs[date] = list; else delete d.checkoffs[date];
      });
    }
    function isChecked(date, itemKey) {
      return (get().checkoffs[date] || []).includes(itemKey);
    }

    // ----- settings screen (step 5) -----
    // These check the input first and throw a plain-English "Not saved: ..."
    // error. The final check is still validateData() inside update(), so
    // nothing invalid can ever be saved, whichever way it comes in.

    function fail(msg) { throw new Error("Not saved: " + msg); }

    // Trimmed name, or an error if it's empty, too long, or already used.
    function checkName(list, name, exceptId, what) {
      const n = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
      if (!n) fail(what + " name can't be empty.");
      if (n.length > NAME_MAX) fail(what + " name is too long (max " + NAME_MAX + " characters).");
      if (list.some((x) => x.id !== exceptId && x.name.toLowerCase() === n.toLowerCase())) {
        fail("there is already a " + what.toLowerCase() + " called '" + n + "'.");
      }
      return n;
    }

    // A readable id made from the name ("Fluid Mechanics" -> "fluid-mechanics").
    function idFromName(list, name) {
      const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "item";
      let id = base, i = 2;
      while (list.some((x) => x.id === id)) id = base + "-" + i++;
      return id;
    }

    function checkExam(examDate, confirmed) {
      const date = examDate === "" || examDate === undefined ? null : examDate;
      if (date !== null && !isDateStr(date)) fail("exam date isn't a real date.");
      if (confirmed && date === null) fail("set an exam date before marking it confirmed.");
      return { examDate: date, examDateConfirmed: !!confirmed };
    }

    function checkChoreFields(minDays, maxDays, lastDone) {
      if (!isInt(minDays) || minDays < 1 || minDays > 365) fail("'every X days' needs a whole number from 1 to 365.");
      if (!isInt(maxDays) || maxDays < 1 || maxDays > 365) fail("'to Y days' needs a whole number from 1 to 365.");
      if (maxDays < minDays) fail("the second number of days (" + maxDays + ") can't be smaller than the first (" + minDays + ").");
      const last = lastDone === "" || lastDone === undefined ? null : lastDone;
      if (last !== null && !isDateStr(last)) fail("'last done' isn't a real date.");
      if (last !== null && last > today()) fail("'last done' can't be in the future.");
      return last;
    }

    function addSubject({ name, examDate = null, examDateConfirmed = false }) {
      return update((d) => {
        const n = checkName(d.subjects, name, null, "Subject");
        const s = Object.assign({ id: idFromName(d.subjects, n), name: n }, checkExam(examDate, examDateConfirmed));
        d.subjects.push(s);
        return s;
      });
    }

    function updateSubject(id, { name, examDate = null, examDateConfirmed = false }) {
      return update((d) => {
        const s = findById(d.subjects, id, "Subject");
        s.name = checkName(d.subjects, name, id, "Subject");
        Object.assign(s, checkExam(examDate, examDateConfirmed));
        return s;
      });
    }

    // How much is logged for a subject (shown before removing it).
    function subjectUsage(id) {
      const list = get().studySessions.filter((s) => s.subjectId === id);
      return { sessions: list.length, minutes: list.reduce((a, s) => a + s.minutes, 0) };
    }

    // Removes the subject AND its logged study sessions (a session must
    // belong to a subject). The screen warns with the numbers first.
    function removeSubject(id) {
      return update((d) => {
        findById(d.subjects, id, "Subject");
        const removed = d.studySessions.filter((s) => s.subjectId === id).length;
        d.subjects = d.subjects.filter((s) => s.id !== id);
        d.studySessions = d.studySessions.filter((s) => s.subjectId !== id);
        return { removedSessions: removed };
      });
    }

    function addChore({ name, minDays, maxDays, lastDone = null }) {
      return update((d) => {
        const n = checkName(d.chores, name, null, "Chore");
        const last = checkChoreFields(minDays, maxDays, lastDone);
        const c = { id: idFromName(d.chores, n), name: n, minDays, maxDays, lastDone: last };
        d.chores.push(c);
        if (last) (d.choreLog = d.choreLog || []).push({ id: newId(), choreId: c.id, date: last });
        return c;
      });
    }

    function updateChore(id, { name, minDays, maxDays, lastDone = null }) {
      return update((d) => {
        const c = findById(d.chores, id, "Chore");
        c.name = checkName(d.chores, name, id, "Chore");
        const last = checkChoreFields(minDays, maxDays, lastDone);
        d.choreLog = d.choreLog || [];
        if (last !== c.lastDone && last !== null && !d.choreLog.some((l) => l.choreId === id && l.date === last)) d.choreLog.push({ id: newId(), choreId: id, date: last });
        c.lastDone = last;
        c.minDays = minDays; c.maxDays = maxDays;
        return c;
      });
    }

    function removeChore(id) {
      return update((d) => {
        findById(d.chores, id, "Chore");
        d.chores = d.chores.filter((c) => c.id !== id);
        d.choreLog = (d.choreLog || []).filter((l) => l.choreId !== id);
      });
    }

    function getSettings() { return settingsOf(get()); }

    // Change some settings, e.g. setSettings({ runs: 3 }). Checked as a whole.
    function setSettings(changes) {
      return update((d) => {
        const next = Object.assign(settingsOf(d), changes);
        for (const k of Object.keys(next)) if (!(k in DEFAULT_SETTINGS)) fail("unknown setting '" + k + "'.");
        const problems = validateSettings(next);
        if (problems.length) fail(problems.join("; ") + ".");
        d.settings = next;
        return clone(next);
      });
    }

    // ----- reminders -----
    // Checks what was typed and returns a clean reminder (without id).
    // Empty optional fields are fine; "" dates/times become null.
    function checkReminder({ name, startDate, endDate = null, time = null, description = "", location = "", carryOver = false, hourly = true, weekly = null }) {
      const n = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
      if (!n) fail("the reminder needs a name.");
      if (n.length > REMINDER_NAME_MAX) fail("name is too long (max " + REMINDER_NAME_MAX + " characters).");
      if (!startDate) fail("the reminder needs a start date.");
      if (!isDateStr(startDate)) fail("start date isn't a real date.");
      const end = endDate === "" || endDate === undefined ? null : endDate;
      if (end !== null && !isDateStr(end)) fail("end date isn't a real date.");
      if (end !== null && end < startDate) fail("end date can't be before the start date.");
      const t = time === "" || time === undefined ? null : time;
      if (t !== null && !isTimeStr(t)) fail("time isn't a real time (use e.g. 14:30).");
      const desc = typeof description === "string" ? description.trim() : "";
      if (desc.length > REMINDER_DESC_MAX) fail("description is too long (max " + REMINDER_DESC_MAX + " characters).");
      const loc = typeof location === "string" ? location.trim().replace(/\s+/g, " ") : "";
      if (loc.length > REMINDER_PLACE_MAX) fail("location is too long (max " + REMINDER_PLACE_MAX + " characters).");
      const wk = weekly === "" || weekly === null || weekly === undefined ? null : Number(weekly);
      if (wk !== null && (!isInt(wk) || wk < 0 || wk > 6)) fail("pick a day of the week for a weekly reminder.");
      const r = { name: n, startDate, endDate: end, time: t, description: desc, location: loc, carryOver: !!carryOver, hourly: hourly !== false, weekly: wk };
      if (wk === null && end === startDate) r.endDate = null; // a one-day reminder
      if (wk !== null && !nextOccurrence(r, startDate)) fail("there's no " + WEEKDAYS[wk] + " between the start date and the end date.");
      return r;
    }

    function addReminder(fields) {
      return update((d) => {
        const r = Object.assign({ id: newId(), doneDates: [] }, checkReminder(fields));
        d.reminders.push(r);
        return r;
      });
    }

    function updateReminder(id, fields) {
      return update((d) => {
        const r = findById(d.reminders, id, "Reminder");
        Object.assign(r, checkReminder(fields));
        return r;
      });
    }

    // Marks a reminder done (or not done) for one day. Only the last 60 days are kept.
    function setReminderDone(id, day, done = true) {
      if (!isDateStr(day)) fail("that isn't a real date.");
      return update((d) => {
        const r = findById(d.reminders, id, "Reminder");
        const rest = r.doneDates.filter((x) => x !== day);
        r.doneDates = (done ? rest.concat(day) : rest).sort().slice(-60);
        return r;
      });
    }

    // Stops a weekly reminder from today on: earlier weeks stay (as past), today's and
    // later ones are gone. If it never happened yet, it's removed. Returns { removed }.
    function stopReminder(id, day = today()) {
      return update((d) => {
        const r = findById(d.reminders, id, "Reminder");
        if (!isWeekly(r)) fail("only weekly reminders can be stopped. Use Delete instead.");
        const prev = prevOccurrence(r, day);
        if (!prev) { d.reminders = d.reminders.filter((x) => x.id !== id); return { removed: true }; }
        r.endDate = prev;
        r.carryOver = false; // stopping also stops an unfinished week from coming back
        return { removed: false };
      });
    }

    function removeReminder(id) {
      return update((d) => {
        findById(d.reminders, id, "Reminder");
        d.reminders = d.reminders.filter((r) => r.id !== id);
      });
    }

    // ----- holiday mode -----
    // Starts a holiday (from `start`, default today; `end` empty = until switched off).
    // Only one holiday can be on or planned at a time.
    function startHoliday({ start = today(), end = null } = {}) {
      if (!isDateStr(start)) fail("pick the first day of the holiday.");
      if (end === "") end = null;
      if (end !== null && !isDateStr(end)) fail("the end date isn't a real date.");
      if (end !== null && end < start) fail("the holiday can't end before it starts.");
      if (end !== null && end < today()) fail("that holiday is already over.");
      return update((d) => {
        if (currentHoliday(d.holidays, today())) fail("a holiday is already on or planned. Change or end that one first.");
        const p = { start, end };
        d.holidays.push(p);
        d.holidays.sort((a, b) => a.start.localeCompare(b.start));
        return p;
      });
    }

    // Changes the last day of the current (or planned) holiday. Empty = until switched off.
    function setHolidayEnd(end) {
      if (end === "" || end === undefined) end = null;
      if (end !== null && !isDateStr(end)) fail("the end date isn't a real date.");
      if (end !== null && end < today()) fail("the end date can't be in the past. Use End holiday instead.");
      return update((d) => {
        const p = currentHoliday(d.holidays, today());
        if (!p) fail("there is no holiday to change.");
        if (end !== null && end < p.start) fail("the holiday can't end before it starts (" + p.start + ").");
        p.end = end;
        return p;
      });
    }

    // Ends the holiday now: today is a normal day again. A holiday that hasn't
    // started yet (or started today) is removed. Returns { removed }.
    function endHoliday() {
      const day = today();
      return update((d) => {
        const p = currentHoliday(d.holidays, day);
        if (!p) fail("holiday mode isn't on.");
        if (p.start >= day) { d.holidays = d.holidays.filter((x) => x !== p); return { removed: true }; }
        p.end = shiftDays(day, -1);
        return { removed: false };
      });
    }

    // ----- backups: export / import -----
    function exportJSON() {
      load(); // always start from what is saved (another tab may have changed it)
      return JSON.stringify({ app: APP_ID, exportedAt: new Date().toISOString(), data }, null, 2);
    }

    // Step 1 of import: read and check the file, change nothing.
    // Returns { ok, errors, data, summary }.
    function checkImport(text) {
      const parsed = tryParse(text);
      if (parsed === undefined) return { ok: false, errors: ["File is not valid JSON."] };
      if (!parsed || parsed.app !== APP_ID || !parsed.data) {
        return { ok: false, errors: ["This is not a Daily Planner backup file."] };
      }
      let doc;
      try { doc = migrate(clone(parsed.data)); } catch (err) { return { ok: false, errors: [err.message] }; }
      const errors = validateData(doc);
      if (errors.length) return { ok: false, errors };
      const summary = {
        exportedAt: parsed.exportedAt || "unknown",
        subjects: doc.subjects.length,
        studySessions: doc.studySessions.length,
        training: doc.training.length,
        metricDays: Object.keys(doc.metrics).length,
        reminders: doc.reminders.length,
      };
      return { ok: true, errors: [], data: doc, summary };
    }

    // Step 2 of import: replace everything. The current data is saved first
    // under "planner.backup.before-import", so an import can be undone.
    function applyImport(checked) {
      if (!checked || !checked.ok) throw new Error("Import was not checked or is invalid.");
      load(); // always start from what is saved (another tab may have changed it)
      storage.setItem(KEY_BEFORE_IMPORT, JSON.stringify(data));
      const before = data;
      data = clone(checked.data);
      try { persist(); } catch (err) { data = before; throw err; }
    }

    function undoImport() {
      const text = storage.getItem(KEY_BEFORE_IMPORT);
      if (text === null) throw new Error("No import to undo.");
      const result = checkImport(JSON.stringify({ app: APP_ID, data: JSON.parse(text) }));
      if (!result.ok) throw new Error("Saved pre-import copy is invalid.");
      data = result.data;
      persist();
    }

    return {
      load, get, update, warnings,
      setExamDate,
      addStudySession, deleteStudySession, studyMinutes,
      markChoreDone, unmarkChoreDone, setChoreRange,
      addSubject, updateSubject, removeSubject, subjectUsage,
      addChore, updateChore, removeChore,
      addReminder, updateReminder, removeReminder, setReminderDone, stopReminder,
      startHoliday, setHolidayEnd, endHoliday,
      getSettings, setSettings,
      addGym, addRun, addFootball, addSport, deleteTraining,
      setMetrics, getMetrics,
      setChecked, isChecked,
      exportJSON, checkImport, applyImport, undoImport,
    };
  }

  // ---------- browser-only helpers for backup files ----------

  function downloadBackup(store) {
    const blob = new Blob([store.exportJSON()], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "planner-backup-" + toDateStr(new Date()) + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // Reads a chosen file, checks it, asks for confirmation, then imports.
  // Resolves to a short message for the user.
  function importBackupFile(store, file, confirmFn) {
    const ask = confirmFn || ((msg) => window.confirm(msg));
    return file.text().then((text) => {
      const res = store.checkImport(text);
      if (!res.ok) return "Import failed: " + res.errors.slice(0, 3).join("; ");
      const s = res.summary;
      const msg = "Replace ALL current data with this backup?\n\n" +
        "Backup from: " + s.exportedAt + "\n" +
        s.studySessions + " study sessions, " + s.training + " training entries, " +
        s.metricDays + " days of Whoop data, " + s.reminders + " reminders.\n\n" +
        "(Your current data is kept as a safety copy.)";
      if (!ask(msg)) return "Import cancelled. Nothing changed.";
      store.applyImport(res);
      return "Backup imported.";
    });
  }

  const api = {
    SCHEMA_VERSION, SPORT_HARD_FROM_ZONE, sportIntensity, STUDY_BLOCK_MIN, GROUPS, DEFAULT_SETTINGS, NAME_MAX,
    REMINDER_NAME_MAX, REMINDER_DESC_MAX, REMINDER_PLACE_MAX,
    createStore, defaultData, validateData, validateReminder, validateHolidays, holidayOn, currentHoliday, holidayDaysBetween, reminderGroups, reminderState, reminderOccursOn, reminderCarriedFrom, nextOccurrence, prevOccurrence, WEEKDAYS, validateSettings, validateMetric, settingsOf, migrate, MIGRATIONS,
    isDateStr, toDateStr, dayOf, downloadBackup, importBackupFile,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PlannerData = api;
})(typeof window !== "undefined" ? window : globalThis);
