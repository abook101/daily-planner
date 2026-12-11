// Daily Planner: the Today screen.
//
// How this file works, in short:
//   1. render() reads the saved data, asks plan.js for today's plan, and
//      redraws every card from scratch. Nothing on screen is "remembered"
//      separately, so the screen can never drift from the saved data.
//   2. Every button has a data-action="..." name. One click listener at the
//      bottom looks at that name and runs the matching action.
//   3. Every log goes through act(), which saves an undo copy first, then
//      shows a short message with an Undo button.
//
// Rules worth testing (timer, undo, low energy, week tally) live in
// js/today.js and have their own tests; this file only draws and wires.
// Whoop numbers from the laptop: rules in js/sync.js (tests/sync.test.js).
// The Settings screen is drawn by js/settings.js (render() switches to it).
"use strict";

const store = PlannerData.createStore(window.localStorage);
const L = PlannerLogic;
const T = PlannerToday;
const SY = PlannerSync;
const NF = PlannerNotify;
const CAL = PlannerCalendar;
const LS = window.localStorage;
// Shown at the bottom of Today. Must match CACHE_VERSION in sw.js (a test checks it).
const APP_VERSION = "31";

// Things that only matter while the screen is open (which panel is open, etc.).
const ui = {
  panel: null,           // "gym" | "run" | "football" | "sport" | null: which log form is open
  gymGroups: [],         // chips picked in the gym form
  gymSets: {},           // sets typed in the gym form (kept while chips change)
  sport: { name: "", min: "", zone: null }, // the "other sport" form (kept while the zone chips change)
  editMetrics: false,
  remMenu: null,         // reminder whose "⋯" menu (Delete) is open
  openMetrics: false,    // the empty "Morning metrics" card is expanded for typing
  open: {},              // which <details> sections are expanded
  justSaved: null,       // Settings: the form just saved (its fields are redrawn from the data)
  syncing: false,        // a laptop sync is running right now
  editReminder: null,    // Reminders: id of the reminder being edited
  viewDate: null,        // a day picked in the calendar ("YYYY-MM-DD"), or null = today
  calMonth: null,        // Calendar screen: the month shown ("YYYY-MM")
};

// The day changes at "Day starts at" (default 05:00), not at midnight.
const today = () => PlannerData.dayOf(new Date(), PlannerData.settingsOf(store.get()).dayStart);
// The day the Today screen is showing: today, or a day picked in the calendar.
// Every log button saves to THIS day, so an earlier day can be fixed afterwards.
const viewDay = () => (ui.viewDate && ui.viewDate !== today() ? ui.viewDate : today());
const viewKind = () => CAL.dayKind(viewDay(), today());
const GROUP_NAME = { push: "Push", pull: "Pull", legs: "Legs" };
const groupList = (groups) => groups.map((g) => GROUP_NAME[g]).join(" + ");

// ---------- tiny DOM helper ----------
// h("button", { class: "x", "data-action": "go" }, "Go") makes <button class="x" data-action="go">Go</button>.
// Text is always added as text (never as HTML), so nothing typed can break the page.
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return el;
}
const fill = (id, ...children) => {
  const el = document.getElementById(id);
  el.replaceChildren(...children.flat().filter(Boolean));
};
// A <details> that stays open/closed across redraws.
function details(name, summary, ...content) {
  const d = h("details", { class: "more", "data-open-name": name, open: !!ui.open[name] }, h("summary", {}, summary), ...content);
  d.addEventListener("toggle", () => { ui.open[name] = d.open; });
  return d;
}
const val = (id) => { const el = document.getElementById(id); return el ? el.value : ""; };

// ---------- messages + undo ----------
let toastTimer = null;
function showToast(text, withUndo) {
  document.getElementById("toast-text").textContent = text;
  document.getElementById("toast-undo").hidden = !withUndo;
  const t = document.getElementById("toast");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, withUndo ? 8000 : 5000);
}

// Runs a log action with an undo copy. Returns true if it was saved.
function act(label, fn) {
  try {
    T.withUndo(store, LS, label, fn, Date.now());
    showToast("Logged: " + label, true);
    render();
    return true;
  } catch (err) {
    showToast(T.friendlyError(err), false);
    return false;
  }
}

function undo() {
  try {
    const label = T.undoLast(store, LS, Date.now());
    showToast("Undone: " + label, false);
  } catch (err) {
    showToast(err.message, false);
  }
  render();
}

// =====================================================================
// Cards
// =====================================================================

function renderHeader(plan, kind) {
  const day = plan.date;
  document.getElementById("day-title").textContent = CAL.relativeLabel(day, today());
  document.getElementById("today-date").textContent = CAL.longDate(day);
  const isToday = kind === "today";
  document.getElementById("low-energy").checked = plan.lowEnergy;
  document.getElementById("low-energy-label").hidden = !isToday;
  document.getElementById("low-energy-label").classList.toggle("on", plan.lowEnergy);
  document.getElementById("low-energy-banner").hidden = !plan.lowEnergy;
  const hb = document.getElementById("holiday-banner");
  hb.hidden = !plan.holiday;
  if (plan.holiday) fill("holiday-banner",
    h("span", {}, holidayText(plan.holiday, day) + (isToday ? " No chores or study today." : " No chores or study on holiday days.")),
    isToday ? h("button", { type: "button", class: "link", "data-action": "holiday-end" }, "End holiday") : null);

  // ‹ day › picker (always there; the Today button only when another day is shown)
  const nav = document.getElementById("day-nav");
  nav.hidden = false;
  fill("day-nav",
    h("button", { type: "button", class: "secondary", "data-action": "day-prev", "aria-label": "Previous day" }, "‹"),
    h("button", { type: "button", class: "secondary day-pick", "data-action": "open-calendar" }, CAL.relativeLabel(day, today()) + (isToday ? "" : ", " + shortDay(day))),
    h("button", { type: "button", class: "secondary", "data-action": "day-next", "aria-label": "Next day" }, "›"),
    isToday ? null : h("button", { type: "button", "data-action": "day-today" }, "Today"));
  const note = document.getElementById("day-banner");
  note.hidden = isToday;
  note.textContent = kind === "past"
    ? "An earlier day. Add what you forgot to log or remove a mistake: today's plan and chore due dates follow."
    : "A preview: a best guess from what's logged so far. It changes as you log things.";

  const upcoming = plan.exams.filter((e) => e.daysLeft === null || e.daysLeft >= 0);
  const chips = upcoming.map((e) => {
    const cls = e.daysLeft === null ? "" : e.daysLeft <= 7 ? " urgent" : e.daysLeft <= 21 ? " soon" : "";
    const big = e.daysLeft === null ? "?" : e.daysLeft === 0 ? "Today" : e.daysLeft + "d";
    const when = e.examDate ? new Date(e.examDate + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "no date";
    return h("div", { class: "exam" + cls, title: e.name + (e.confirmed ? "" : " (date not final)") },
      h("span", { class: "exam-days" }, big),
      h("span", { class: "exam-name" }, T.shortName(e.subjectId, e.name)),
      h("span", { class: "exam-date" }, when + (e.confirmed ? "" : " ~")));
  });
  // One quiet line; the full list opens on tap.
  const next = upcoming.find((e) => e.daysLeft !== null);
  fill("exam-strip", upcoming.length
    ? details("exams", next ? "Next exam: " + T.shortName(next.subjectId, next.name) + " · " + (next.daysLeft === 0 ? "today" : next.daysLeft + (next.daysLeft === 1 ? " day" : " days")) : "Exams", h("div", { class: "exam-strip" }, chips))
    : h("p", { class: "muted small" }, "No upcoming exams."));

  const u = T.getUndo(LS, Date.now());
  const pill = document.getElementById("undo-pill");
  pill.hidden = !u;
  if (u) pill.textContent = "↶ Undo last: " + u.label;
}

const shortDay = (d) => new Date(d + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" });

// The laptop sync line under the metrics: status + "Sync now".
function syncFooter() {
  if (!SY.getConfig(LS)) {
    return h("p", { class: "muted small tight" }, "Whoop numbers can come from your laptop automatically: ",
      h("button", { type: "button", class: "link inline", "data-action": "open-settings", "data-section": "sync" }, "set up in Settings"), ".");
  }
  const st = SY.statusLine(LS, Date.now());
  return h("div", { class: "sync-line" + (st.ok ? "" : " bad") },
    h("span", { class: "small" }, ui.syncing ? "Syncing with laptop…" : st.text),
    h("button", { type: "button", class: "link", "data-action": "sync-now", disabled: ui.syncing }, "Sync now"));
}

// You typed numbers today, and the laptop has different ones from Whoop.
function whoopOfferBox(data, day) {
  const w = SY.whoopOffer(data, SY.latestDays(LS), day);
  if (!w) return null;
  const parts = [w.recovery !== null && w.recovery + "%", w.hrv !== null && w.hrv + " ms", w.rhr !== null && w.rhr + " bpm"].filter(Boolean);
  return h("div", { class: "offer" },
    h("span", { class: "small" }, "Whoop says " + parts.join(" · ") + ". Your typed numbers are kept unless you switch."),
    h("button", { type: "button", class: "secondary", "data-action": "metrics-use-whoop" }, "Use Whoop numbers"));
}

// Nothing for today yet. If Whoop synced earlier days, say so, so it doesn't look broken.
function noMetricsNote(data, day) {
  if (day !== today()) return h("p", { class: "muted small tight" }, "No numbers for this day. Type them in if you have them: they feed the recovery check for training.");
  const last = SY.getConfig(LS) ? SY.lastWhoopDay(data, day) : null;
  if (!last) return h("p", { class: "muted small tight" }, "No Whoop data yet today. Type what the Whoop app shows (any you have).");
  const when = new Date(last.date + "T12:00").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const parts = [last.recovery != null && last.recovery + "%", last.hrv != null && "HRV " + last.hrv, last.rhr != null && "RHR " + last.rhr].filter(Boolean);
  return h("div", {},
    h("p", { class: "muted small tight" }, "Whoop hasn't scored today yet (it does after you wake up and your sleep ends). It fills in by itself on the next sync, or type the numbers now."),
    h("p", { class: "muted small tight" }, "Last from Whoop: " + when + " · " + parts.join(" · ")));
}

const st_ok = () => !SY.getConfig(LS) || SY.statusLine(LS, Date.now()).ok;

function renderMetrics(data, day) {
  const m = data.metrics[day] || null;
  const badge = m ? h("span", { class: "badge " + (m.source === "whoop" ? "whoop" : "") }, m.source === "whoop" ? "From Whoop" : "Typed in") : null;
  const head = h("div", { class: "card-head" }, h("h2", {}, "Morning metrics"), badge);
  const show = (x, unit) => (x === null || x === undefined ? "–" : x + unit);

  if (m && !ui.editMetrics) {
    const sleep = (m.sleepHours !== undefined && m.sleepHours !== null) || (m.sleepPerf !== undefined && m.sleepPerf !== null)
      ? h("p", { class: "muted small tight" }, "Sleep " + show(m.sleepHours, " h") + (m.sleepPerf !== undefined && m.sleepPerf !== null ? " · " + m.sleepPerf + "%" : ""))
      : null;
    fill("card-metrics", head,
      h("div", { class: "metric-row" },
        h("div", { class: "metric" }, h("b", {}, show(m.recovery, "%")), h("span", {}, "Recovery")),
        h("div", { class: "metric" }, h("b", {}, show(m.hrv, "")), h("span", {}, "HRV ms")),
        h("div", { class: "metric" }, h("b", {}, show(m.rhr, "")), h("span", {}, "Resting HR")),
        h("button", { type: "button", class: "link", "data-action": "metrics-edit" }, "Edit")),
      sleep,
      whoopOfferBox(data, day),
      day === today() ? syncFooter() : null);
    return;
  }
  if (!m && !ui.editMetrics && !ui.openMetrics) {
    fill("card-metrics", h("div", { class: "card-head" }, h("h2", {}, "Morning metrics"),
      h("button", { type: "button", class: "link", "data-action": "metrics-open" }, "+ Add")),
      h("p", { class: "muted small tight" }, day === today() ? "Not scored yet. Fills in from Whoop on its own." : "No numbers for this day."),
      day === today() && !st_ok() ? syncFooter() : null);
    return;
  }
  const input = (id, label, value, ph) => h("label", { class: "field" }, h("span", {}, label),
    h("input", { id, type: "text", inputmode: "decimal", autocomplete: "off", placeholder: ph, value: value === null || value === undefined ? "" : String(value) }));
  fill("card-metrics", head,
    h("div", { class: "field-row" },
      input("m-recovery", "Recovery %", m && m.recovery, "e.g. 72"),
      input("m-hrv", "HRV (ms)", m && m.hrv, "e.g. 64"),
      input("m-rhr", "Resting HR", m && m.rhr, "e.g. 52")),
    h("div", { class: "btn-row" },
      h("button", { type: "button", "data-action": "metrics-save" }, "Save"),
      h("button", { type: "button", class: "secondary", "data-action": "metrics-cancel" }, "Cancel")),
    null);
}

function renderTraining(plan, data, day, kind) {
  const s = plan.training;
  const zone = s.recovery && s.recovery.zone;
  const logged = data.training.filter((t) => t.date === day);
  const past = kind === "past", future = kind === "future";
  const week = T.weekTally(data.training, day, data.settings);

  const describe = (t) => {
    if (t.type === "gym") {
      const sets = t.sets ? " · " + Object.entries(t.sets).map(([g, n]) => GROUP_NAME[g] + " " + n + " sets").join(", ") : "";
      return "Gym: " + groupList(t.groups) + sets;
    }
    const mins = t.durationMin ? t.durationMin + " min" : "";
    if (t.type === "run") return "Run" + (t.distanceKm ? " " + t.distanceKm + " km" : "") + (mins ? " · " + mins : "");
    if (t.type === "sport") return t.name + (mins ? " · " + mins : "") + " · Zone " + t.hrZone + " (" + PlannerData.sportIntensity(t.hrZone) + " cardio)";
    return "Football" + (mins ? " · " + mins : "");
  };

  const tab = (name, label) => h("button", {
    type: "button", class: "secondary" + (ui.panel === name ? " active" : ""), "data-action": "panel", "data-panel": name,
  }, label);

  let panel = null;
  if (ui.panel === "gym") {
    panel = h("div", { class: "panel" },
      h("div", { class: "chips" }, ["push", "pull", "legs"].map((g) => h("button", {
        type: "button", class: "chip" + (ui.gymGroups.includes(g) ? " on" : ""), "data-action": "gym-chip", "data-group": g,
      }, GROUP_NAME[g]))),
      ui.gymGroups.length ? h("div", { class: "field-row" }, ui.gymGroups.map((g) => h("label", { class: "field" },
        h("span", {}, GROUP_NAME[g] + " sets"),
        h("input", { id: "sets-" + g, type: "text", inputmode: "numeric", placeholder: "optional", value: ui.gymSets[g] || "" })))) : null,
      h("button", { type: "button", class: "wide", "data-action": "log-gym" },
        ui.gymGroups.length ? "Log gym: " + groupList(ui.gymGroups) : "Pick Push / Pull / Legs"));
  } else if (ui.panel === "run") {
    panel = h("div", { class: "panel" },
      h("div", { class: "field-row" },
        h("label", { class: "field" }, h("span", {}, "Distance (km)"), h("input", { id: "run-km", type: "text", inputmode: "decimal", placeholder: "e.g. 5" })),
        h("label", { class: "field" }, h("span", {}, "Duration (min)"), h("input", { id: "run-min", type: "text", inputmode: "numeric", placeholder: "e.g. 30" }))),
      h("button", { type: "button", class: "wide", "data-action": "log-run" }, "Log run"));
  } else if (ui.panel === "football") {
    panel = h("div", { class: "panel" },
      h("div", { class: "field-row" },
        h("label", { class: "field" }, h("span", {}, "Duration (min, optional)"), h("input", { id: "fb-min", type: "text", inputmode: "numeric", placeholder: "e.g. 90" }))),
      h("button", { type: "button", class: "wide", "data-action": "log-football" }, "Log football"));
  }

  if (ui.panel === "sport") {
    const z = ui.sport.zone;
    panel = h("div", { class: "panel" },
      h("div", { class: "field-row" },
        h("label", { class: "field" }, h("span", {}, "Sport"), h("input", { id: "sp-name", type: "text", maxlength: "40", placeholder: "e.g. Padel", value: ui.sport.name })),
        h("label", { class: "field" }, h("span", {}, "Duration (min)"), h("input", { id: "sp-min", type: "text", inputmode: "numeric", placeholder: "e.g. 60", value: ui.sport.min }))),
      h("p", { class: "muted small", style: "margin-bottom: 0" }, "Average heart rate zone"),
      h("div", { class: "chips zones" }, [1, 2, 3, 4, 5].map((n) => h("button", {
        type: "button", class: "chip" + (z === n ? " on" : ""), "data-action": "sport-zone", "data-zone": String(n),
      }, String(n)))),
      h("p", { class: "muted small tight" }, z ? "Zone " + z + " counts as " + PlannerData.sportIntensity(z) + " cardio (" + (PlannerData.sportIntensity(z) === "hard" ? "like football" : "like a zone 2 run") + ")." : "Zone 3–5 counts as hard cardio, zone 1–2 as light."),
      h("button", { type: "button", class: "wide", "data-action": "log-sport" }, "Log sport"));
  }

  const pill = (label, have, target) => h("span", { class: "pill" + (target && have >= target ? " met" : "") },
    label + " " + have + (target ? "/" + target : ""));

  fill("card-training",
    h("div", { class: "card-head" }, h("h2", {}, "Training"),
      zone ? h("span", { class: "badge zone-" + zone }, "Recovery " + zone) : null),
    past ? null : h("p", { class: "suggest" }, s.label),
    past || !s.detail ? null : h("p", { class: "muted small tight" }, s.detail),
    past ? null : details("training-why", "Why?", h("p", { class: "muted small" }, s.reason)),
    past && !logged.length ? h("p", { class: "muted" }, "Nothing logged for training on this day.") : null,
    logged.length && !future ? h("ul", { class: "logged study-logged" }, logged.map((t) => h("li", {},
      h("span", {}, "✓ " + describe(t)),
      h("button", { type: "button", class: "link danger-link", "data-action": "training-remove", "data-id": t.id,
        "aria-label": "Remove " + describe(t) }, "Remove")))) : null,
    future ? null : details("log-training", "+ Log a workout", h("div", { class: "btn-row tabs" }, tab("gym", "Gym"), tab("run", "Run"), tab("football", "Football"), tab("sport", "Other sport")), panel),
    future ? null : details("week-tally", "This week", h("div", { class: "pills" },
      pill("Push", week.groups.push, week.targets.push),
      pill("Pull", week.groups.pull, week.targets.pull),
      pill("Legs", week.groups.legs, week.targets.legs),
      h("span", { class: "pill" + (week.gymSessions >= week.gymMin ? " met" : "") }, "Gym " + week.gymSessions + "/" + week.gymMin + "–" + week.gymMax),
      pill("Runs", week.runs, 0),
      week.football ? pill("Football", week.football, 0) : null,
      week.sportsHard ? pill("Other hard", week.sportsHard, 0) : null,
      week.sportsLight ? pill("Other light", week.sportsLight, 0) : null),
      h("p", { class: "muted small tight" }, "Mon–Sun" + (past ? ", up to this day" : "") + ". A group counts with 3+ sets.")));
}

function renderStudy(plan, data, day, kind) {
  const timer = kind === "today" ? T.getTimer(LS) : null;
  const logged = T.studyLogged(data, day);
  const minutesToday = logged.todayMinutes;

  const runningRow = (t) => h("div", { class: "timer" },
    h("div", { class: "timer-clock" }, h("span", { "data-timer": "clock" }, "0:00"), h("span", { class: "muted" }, " / " + t.minutes + ":00")),
    h("div", { class: "bar" }, h("div", { class: "bar-fill", "data-timer": "bar" })),
    h("div", { class: "btn-row" },
      h("button", { type: "button", "data-action": "timer-finish" }, "Finish & log"),
      h("button", { type: "button", class: "secondary", "data-action": "timer-cancel" }, "Cancel")));

  // A block is done once today's minutes for its subject reach its length,
  // however they were logged (one entry or several short ones).
  const blocks = kind === "past" ? [] : L.studyProgress(data, day, plan.study.blocks).map((b) => {
    const done = b.done;
    const running = timer && timer.blockKey === b.key;
    let action;
    if (kind === "future") action = null;
    else if (done) action = h("p", { class: "done-text" }, "✓ Done");
    else if (running) action = runningRow(timer);
    else action = h("div", { class: "btn-row" },
      h("button", { type: "button", "data-action": "timer-start", "data-key": b.key, disabled: !!timer }, "▶ Start " + b.minutes + " min"),
      h("button", { type: "button", class: "secondary", "data-action": "study-done", "data-key": b.key }, "Did it, log " + (b.minutes - b.logged)));
    return h("div", { class: "item" + (done ? " is-done" : "") },
      h("div", { class: "item-title" }, b.subjectName),
      h("p", { class: "muted small tight" }, b.minutes + " min · " + (b.daysLeft === null ? "no exam date" : b.daysLeft === 0 ? "exam today" : b.daysLeft + " days to exam")),
      !done && b.logged ? h("p", { class: "small tight study-progress" }, b.logged + " of " + b.minutes + " min logged") : null,
      action);
  });

  // A timer that isn't one of today's blocks (e.g. started before midnight).
  const orphan = kind === "today" && timer && !plan.study.blocks.some((b) => b.key === timer.blockKey)
    ? h("div", { class: "item" }, h("div", { class: "item-title" }, timer.subjectName + " (running)"), runningRow(timer)) : null;

  // Everything logged today (timer, "Did it" and "Log other study"), each removable.
  const loggedList = logged.today.length ? h("div", { class: "study-log" },
    h("h3", { class: "sub-head" }, kind === "today" ? "Logged today" : "Logged this day"),
    h("ul", { class: "logged study-logged" }, logged.today.map((s) => h("li", {},
      h("span", {}, "✓ " + s.subjectName + ", " + s.minutes + " min"),
      h("button", { type: "button", class: "link", "data-action": "study-remove", "data-id": s.id,
        "aria-label": "Remove " + s.subjectName + ", " + s.minutes + " min" }, "Remove"))))) : null;
  const weekList = kind !== "future" && logged.week.length
    ? details("study-week", "This week: " + T.formatMinutes(logged.weekMinutes),
      h("ul", { class: "week-study" }, logged.week.map((w) => h("li", {},
        h("span", {}, w.subjectName), h("span", { class: "muted" }, T.formatMinutes(w.minutes))))),
      h("p", { class: "muted small tight" }, "Mon–today, everything you logged."))
    : null;

  const subjects = data.subjects.map((s) => h("option", { value: s.id }, s.name));
  fill("card-study",
    h("div", { class: "card-head" }, h("h2", {}, "Study"), kind === "future" ? null : h("span", { class: "badge" }, (kind === "today" ? "Today " : "") + minutesToday + " min")),
    orphan,
    kind === "past" ? (logged.today.length ? null : h("p", { class: "muted" }, "No study logged on this day.")) : blocks.length ? blocks : h("p", { class: "muted" }, plan.study.reason),
    kind === "future" ? null : loggedList,
    weekList,
    kind === "future" ? null : details("study-other", kind === "past" ? "Add study to this day" : "Log other study",
      h("div", { class: "field-row" },
        h("label", { class: "field grow" }, h("span", {}, "Subject"), h("select", { id: "other-subject" }, subjects)),
        h("label", { class: "field" }, h("span", {}, "Minutes"), h("input", { id: "other-min", type: "text", inputmode: "numeric", value: String(PlannerData.settingsOf(data).studyBlockMin) }))),
      h("button", { type: "button", class: "wide", "data-action": "study-other" }, "Log study")));
  tick();
}

function renderChores(plan, data, day, kind) {
  if (kind === "past") return renderChoresPast(data, day);
  const statusOf = {};
  for (const c of plan.chores.all) statusOf[c.choreId] = c;
  const row = (choreId, name, sub) => {
    const c = statusOf[choreId];
    const done = c.status === "done-today";
    const logged = kind === "today" && (data.choreLog || []).some((l) => l.choreId === choreId && l.date === day);
    return h("div", { class: "chore" + (done ? " is-done" : "") },
      h("div", {},
        h("div", { class: "item-title" }, name),
        h("span", { class: "status st-" + c.status }, c.label),
        sub ? h("span", { class: "muted small" }, " · " + sub) : null),
      kind === "future" ? null
        : done ? h("span", { class: "done-text" }, "✓", logged ? h("button", { type: "button", class: "link danger-link", "data-action": "chore-remove", "data-id": choreId, "aria-label": "Remove " + name + " done" }, "Remove") : null)
        : h("button", { type: "button", class: "check", "data-action": "chore-done", "data-id": choreId, "aria-label": "Mark " + name + " done" }, "Done"));
  };
  const every = (c) => c.minDays === c.maxDays ? "every " + c.maxDays + " d" : "every " + c.minDays + "–" + c.maxDays + " d";
  fill("card-chores",
    h("h2", {}, "Chores"),
    plan.chores.chores.map((c) => row(c.choreId, c.name, null)),
    details("chores-all", "All chores", plan.chores.all.map((c) => row(c.choreId, c.name, every(c)))));
}

// An earlier day: every chore, with "Done" (logs it on that day) or "Remove" (takes the log back).
function renderChoresPast(data, day) {
  const doneOn = new Set((data.choreLog || []).filter((l) => l.date === day).map((l) => l.choreId));
  fill("card-chores",
    h("h2", {}, "Chores"),
    h("p", { class: "muted small tight" }, "Mark what you did on this day, or remove one you logged by mistake. Due dates update."),
    data.chores.map((c) => h("div", { class: "chore" + (doneOn.has(c.id) ? " is-done" : "") },
      h("div", {}, h("div", { class: "item-title" }, c.name)),
      doneOn.has(c.id)
        ? h("span", { class: "done-text" }, "✓", h("button", { type: "button", class: "link danger-link", "data-action": "chore-remove", "data-id": c.id, "aria-label": "Remove " + c.name + " done" }, "Remove"))
        : h("button", { type: "button", class: "check", "data-action": "chore-done", "data-id": c.id, "aria-label": "Mark " + c.name + " done on this day" }, "Done"))));
}

let lastDay = null;
function render() {
  pushSoon();
  const day = today();
  lastDay = day;
  if (ui.viewDate && ui.viewDate === day) ui.viewDate = null;
  // Three screens on one page: Today, Settings (#settings) or Reminders (#reminders).
  const inSettings = isSettingsView();
  const inReminders = !inSettings && isRemindersView();
  const inCalendar = !inSettings && !inReminders && isCalendarView();
  document.body.classList.toggle("in-settings", inSettings);
  document.body.classList.toggle("in-reminders", inReminders);
  document.body.classList.toggle("in-calendar", inCalendar);
  document.getElementById("settings-view").hidden = !inSettings;
  document.getElementById("reminders-view").hidden = !inReminders;
  document.getElementById("calendar-view").hidden = !inCalendar;
  if (inSettings) { renderSettings(); return; }
  if (inReminders) { renderReminders(); return; }
  if (inCalendar) { renderCalendar(); return; }
  const data = store.get();
  const vday = viewDay(), kind = viewKind();
  const plan = L.planDay(data, vday, { lowEnergy: kind === "today" && T.isLowEnergy(LS, vday) });
  renderHeader(plan, kind);
  renderRemindersCard(data, vday, kind);
  document.getElementById("card-metrics").hidden = kind === "future";
  if (kind !== "future") renderMetrics(data, vday);
  renderTraining(plan, data, vday, kind);
  renderStudy(plan, data, vday, kind);
  renderChores(plan, data, vday, kind);
}

// Updates only the running timer (every second), without redrawing the cards.
function tick() {
  const t = T.getTimer(LS);
  if (!t) return;
  const ms = T.elapsedMs(t, Date.now());
  document.querySelectorAll('[data-timer="clock"]').forEach((el) => { el.textContent = T.formatClock(ms); });
  const pct = Math.min(100, (ms / (t.minutes * 60000)) * 100);
  document.querySelectorAll('[data-timer="bar"]').forEach((el) => {
    el.style.width = pct + "%";
    el.classList.toggle("full", pct >= 100);
  });
}

// =====================================================================
// Actions (what each button does)
// =====================================================================

function saveGymSetsTyped() {
  for (const g of ui.gymGroups) { const v = val("sets-" + g); if (v !== "") ui.gymSets[g] = v; }
}

// Shows another day on the Today screen (null = today).
function goDay(date) {
  ui.viewDate = date && date !== today() ? date : null;
  ui.panel = null; ui.editMetrics = false; ui.openMetrics = false;
  if (isCalendarView()) history.replaceState(null, "", location.pathname + location.search);
  render();
  window.scrollTo(0, 0);
}

// A removal, with the same Undo button as a log.
function removeWithUndo(label, fn) {
  try {
    T.withUndo(store, LS, label, fn, Date.now());
    showToast(label, true);
  } catch (err) { showToast(T.friendlyError(err), false); }
  render();
}

const actions = {
  "metrics-edit": () => { ui.editMetrics = true; render(); },
  "metrics-cancel": () => { ui.editMetrics = false; ui.openMetrics = false; render(); },
  "metrics-open": () => { ui.openMetrics = true; render(); },
  "metrics-use-whoop": () => {
    const w = SY.whoopOffer(store.get(), SY.latestDays(LS), viewDay());
    if (w) act("Using Whoop numbers", () => SY.useWhoopFor(store, viewDay(), w));
  },
  "sync-now": () => runSync(true),
  "metrics-save": () => {
    const recovery = T.parseNum(val("m-recovery")), hrv = T.parseNum(val("m-hrv")), rhr = T.parseNum(val("m-rhr"));
    if ([recovery, hrv, rhr].some(Number.isNaN)) return showToast("Numbers only, please.", false);
    if (recovery === null && hrv === null && rhr === null) return showToast("Type at least one number.", false);
    if (act("Morning metrics", () => store.setMetrics(viewDay(), { recovery, hrv, rhr, source: "manual" }))) {
      ui.editMetrics = false; ui.openMetrics = false; render();
    }
  },

  panel: (el) => {
    const p = el.dataset.panel;
    if (ui.panel === "gym") saveGymSetsTyped();
    ui.panel = ui.panel === p ? null : p;
    ui.open["log-training"] = true;
    if (ui.panel === "gym") {
      // Pre-pick the suggested muscle groups, so a normal gym day is: + Gym, Log.
      const s = L.planDay(store.get(), viewDay(), { lowEnergy: viewKind() === "today" && T.isLowEnergy(LS, today()) }).training;
      ui.gymGroups = s.type === "gym" && viewKind() === "today" ? s.focus.slice() : [];
      ui.gymSets = {};
    }
    render();
  },
  "gym-chip": (el) => {
    saveGymSetsTyped();
    const g = el.dataset.group;
    ui.gymGroups = ui.gymGroups.includes(g) ? ui.gymGroups.filter((x) => x !== g)
      : ["push", "pull", "legs"].filter((x) => x === g || ui.gymGroups.includes(x));
    render();
  },
  "log-gym": () => {
    saveGymSetsTyped();
    const groups = ui.gymGroups.slice();
    if (!groups.length) return showToast("Pick at least one: Push, Pull or Legs.", false);
    const sets = {};
    for (const g of groups) {
      const n = T.parseNum(ui.gymSets[g]);
      if (Number.isNaN(n)) return showToast(GROUP_NAME[g] + " sets: numbers only.", false);
      if (n !== null) sets[g] = n;
    }
    const hasSets = Object.keys(sets).length > 0;
    if (act("Gym (" + groupList(groups) + ")", () => store.addGym({ groups, sets: hasSets ? sets : null, date: viewDay() }))) {
      ui.panel = null; ui.gymSets = {}; render();
    }
  },
  "log-run": () => {
    const km = T.parseNum(val("run-km")), min = T.parseNum(val("run-min"));
    if (Number.isNaN(km) || Number.isNaN(min)) return showToast("Numbers only, please.", false);
    if (act("Run" + (km ? " " + km + " km" : ""), () => store.addRun({ distanceKm: km, durationMin: min, date: viewDay() }))) {
      ui.panel = null; render();
    }
  },
  "log-football": () => {
    const min = T.parseNum(val("fb-min"));
    if (Number.isNaN(min)) return showToast("Numbers only, please.", false);
    if (act("Football", () => store.addFootball({ durationMin: min, date: viewDay() }))) { ui.panel = null; render(); }
  },

  "sport-zone": (el) => {
    ui.sport = { name: val("sp-name"), min: val("sp-min"), zone: Number(el.dataset.zone) };
    render();
  },
  "log-sport": () => {
    const name = val("sp-name").trim(), min = T.parseNum(val("sp-min")), zone = ui.sport.zone;
    if (!name) return showToast("Give the sport a name.", false);
    if (Number.isNaN(min)) return showToast("Duration: numbers only.", false);
    if (!zone) return showToast("Pick the average heart rate zone.", false);
    if (act(name + " (zone " + zone + ")", () => store.addSport({ name, hrZone: zone, durationMin: min, date: viewDay() }))) {
      ui.panel = null; ui.sport = { name: "", min: "", zone: null }; render();
    }
  },

  "timer-start": (el) => {
    const day = today();
    const b = L.planDay(store.get(), day, { lowEnergy: T.isLowEnergy(LS, day) }).study.blocks.find((x) => x.key === el.dataset.key);
    if (!b) return render();
    try {
      T.startTimer(LS, { blockKey: b.key, subjectId: b.subjectId, subjectName: b.subjectName, minutes: b.minutes, date: day }, Date.now());
    } catch (err) { showToast(err.message, false); }
    render();
  },
  "timer-cancel": () => { T.cancelTimer(LS); showToast("Timer cancelled. Nothing logged.", false); render(); },
  "timer-finish": () => {
    const t = T.getTimer(LS);
    if (!t) return render();
    const r = T.minutesToLog(t, Date.now());
    // Logged on the day the timer STARTED (studying past midnight counts for that day).
    const ok = act(t.subjectName + ", " + r.minutes + " min", () => {
      store.addStudySession({ subjectId: t.subjectId, minutes: r.minutes, date: t.date });
      store.setChecked(t.date, t.blockKey, true);
    });
    if (ok) {
      T.cancelTimer(LS);
      if (r.forgot) showToast("Timer ran " + Math.round(r.real / 60) + " h, so logged " + r.minutes + " min. Wrong? Undo and use \"Log other study\".", true);
      render();
    }
  },
  "study-done": (el) => {
    const day = today();
    const blocks = L.planDay(store.get(), day, { lowEnergy: T.isLowEnergy(LS, day) }).study.blocks;
    const b = L.studyProgress(store.get(), day, blocks).find((x) => x.key === el.dataset.key);
    if (!b || b.done) return render();
    // Logs only what's still missing for this block (the whole block if nothing yet).
    const min = b.minutes - b.logged;
    act(b.subjectName + ", " + min + " min", () => {
      store.addStudySession({ subjectId: b.subjectId, minutes: min, date: day });
      store.setChecked(day, b.key, true);
    });
  },
  "study-other": () => {
    const subjectId = val("other-subject"), min = T.parseNum(val("other-min"));
    if (!min || Number.isNaN(min)) return showToast("Type the minutes studied.", false);
    const name = (store.get().subjects.find((s) => s.id === subjectId) || {}).name || subjectId;
    act(name + ", " + min + " min" + (viewKind() === "today" ? "" : " on " + shortDay(viewDay())), () => store.addStudySession({ subjectId, minutes: min, date: viewDay() }));
  },

  "study-remove": (el) => {
    const s = store.get().studySessions.find((x) => x.id === el.dataset.id);
    if (!s) return render();
    const name = (store.get().subjects.find((x) => x.id === s.subjectId) || {}).name || s.subjectId;
    const label = "Removed " + name + ", " + s.minutes + " min";
    try {
      T.withUndo(store, LS, label, () => store.deleteStudySession(s.id), Date.now());
      showToast(label, true);
    } catch (err) { showToast(T.friendlyError(err), false); }
    render();
  },

  "chore-done": (el) => {
    const c = store.get().chores.find((x) => x.id === el.dataset.id);
    if (c) act(c.name + " done" + (viewKind() === "today" ? "" : " on " + shortDay(viewDay())), () => store.markChoreDone(c.id, viewDay()));
  },
  "chore-remove": (el) => {
    const c = store.get().chores.find((x) => x.id === el.dataset.id);
    if (c) removeWithUndo("Removed " + c.name + " done" + (viewKind() === "today" ? "" : " on " + shortDay(viewDay())), () => store.unmarkChoreDone(c.id, viewDay()));
  },
  "training-remove": (el) => {
    const t = store.get().training.find((x) => x.id === el.dataset.id);
    if (!t) return render();
    const what = t.type === "gym" ? "gym (" + groupList(t.groups) + ")" : t.type === "sport" ? t.name : t.type;
    removeWithUndo("Removed " + what + (viewKind() === "today" ? "" : " on " + shortDay(t.date)), () => store.deleteTraining(t.id));
  },

  // reminders on the day card: Done / Not done / delete for the day being shown
  "day-rem-done": (el) => {
    const r = store.get().reminders.find((x) => x.id === el.dataset.id);
    if (r) act("Done: " + r.name, () => store.setReminderDone(r.id, viewDay(), true));
  },
  "day-rem-undone": (el) => {
    const r = store.get().reminders.find((x) => x.id === el.dataset.id);
    if (r) removeWithUndo("Not done: " + r.name, () => store.setReminderDone(r.id, viewDay(), false));
  },
  "day-rem-menu": (el) => { ui.remMenu = ui.remMenu === el.dataset.id ? null : el.dataset.id; render(); },
  "day-rem-delete": (el) => {
    ui.remMenu = null;
    const r = store.get().reminders.find((x) => x.id === el.dataset.id);
    if (r) removeWithUndo("Deleted reminder: " + r.name, () => store.removeReminder(r.id));
  },

  // day picker + calendar
  "day-prev": () => goDay(L.addDays(viewDay(), -1)),
  "day-next": () => goDay(L.addDays(viewDay(), 1)),
  "day-today": () => goDay(null),
  "open-calendar": () => { ui.calMonth = CAL.monthOf(viewDay()); location.hash = "calendar"; },
  "cal-prev": () => { ui.calMonth = CAL.shiftMonth(ui.calMonth, -1); render(); },
  "cal-next": () => { ui.calMonth = CAL.shiftMonth(ui.calMonth, 1); render(); },
  "cal-pick": (el) => goDay(el.dataset.date),
};

// =====================================================================
// Laptop sync (Whoop). Runs in the background; never blocks the screen.
// =====================================================================

async function runSync(manual) {
  if (ui.syncing) return null;
  ui.syncing = true;
  if (!ui.editMetrics) render();
  let r;
  try {
    r = await SY.syncNow({ store, storage: LS, fetchFn: (url, opts) => window.fetch(url, opts), nowMs: Date.now(), today: today() });
  } finally {
    ui.syncing = false;
  }
  const changed = r.ok && r.report && (r.report.added.length || r.report.updated.length);
  if (manual || changed) showToast(r.message, false);
  // Don't redraw while you're typing numbers (it would clear the boxes).
  if (!ui.editMetrics || isSettingsView()) render();
  return r;
}

function autoSync() {
  if (!document.hidden && SY.shouldAutoSync(LS, Date.now())) runSync(false);
}

// Phone notifications (js/notify.js). After anything changes, send the upcoming events
// to the Worker a moment later. Does nothing when notifications aren't turned on.
let pushTimer = null;
function pushSoon() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushNow, 2500);
}
async function pushNow() {
  if (!NF.getConfig(LS)) return;
  const before = NF.statusLine(LS, Date.now());
  const r = await NF.syncEvents({
    data: store.get(), storage: LS, fetchFn: (u, o) => window.fetch(u, o), nowMs: Date.now(),
    timer: T.getTimer(LS), lowEnergy: (d) => T.isLowEnergy(LS, d), caches: window.caches,
  });
  // Only redraw Settings when the status line changed (so typing isn't disturbed).
  if (!r.skipped && isSettingsView() && NF.statusLine(LS, Date.now()) !== before && !document.activeElement.closest("#settings-main")) render();
}

function setupEvents() {
  // The reminder "⋯" menu closes on any other tap or on scrolling, and goes back to the dots.
  const closeRemMenu = () => {
    if (!ui.remMenu) return;
    ui.remMenu = null;
    if (!isSettingsView() && !isRemindersView() && !isCalendarView()) renderRemindersCard(store.get(), viewDay(), viewKind());
  };
  window.addEventListener("scroll", closeRemMenu, { passive: true });
  document.body.addEventListener("click", (e) => {
    if (ui.remMenu && !e.target.closest('[data-action="day-rem-menu"], [data-action="day-rem-delete"]')) closeRemMenu();
    const el = e.target.closest("[data-action]");
    if (!el || el.disabled) return;
    const fn = actions[el.dataset.action] || settingsActions[el.dataset.action] || remindersActions[el.dataset.action] || notifyActions[el.dataset.action];
    if (fn) fn(el);
  });
  document.getElementById("toast-undo").addEventListener("click", () => {
    document.getElementById("toast").hidden = true;
    undo();
  });
  document.getElementById("undo-pill").addEventListener("click", undo);
  document.getElementById("low-energy").addEventListener("change", (e) => {
    T.setLowEnergy(LS, today(), e.target.checked);
    render();
  });
  // Coming back to the app (or another tab saved something): redraw.
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { render(); autoSync(); } });
  window.addEventListener("storage", () => render());
  // Gear / back button (and the phone's back gesture in a browser tab).
  window.addEventListener("hashchange", () => { render(); window.scrollTo(0, 0); });
  // Timer every second; new day after midnight.
  setInterval(() => { if (today() !== lastDay) render(); else tick(); }, 1000);
}

// =====================================================================
// Backup card + offline support (from steps 1 and 2)
// =====================================================================

function setBackupStatus(text) {
  document.getElementById("backup-status").textContent = text;
}

function loadData() {
  store.load();
  // If the saved data had to be repaired, say so instead of failing silently.
  if (store.warnings.length) setBackupStatus(store.warnings.join(" "));
}

function setupBackupButtons() {
  const fileInput = document.getElementById("import-file");
  document.getElementById("export-btn").addEventListener("click", () => {
    PlannerData.downloadBackup(store);
    setBackupStatus("Backup file downloaded.");
  });
  document.getElementById("import-btn").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const file = fileInput.files[0];
    if (!file) return;
    PlannerData.importBackupFile(store, file)
      .then((msg) => { if (msg === "Backup imported.") T.clearUndo(LS); setBackupStatus(msg); render(); })
      .catch((err) => setBackupStatus("Import failed: " + err.message))
      .finally(() => { fileInput.value = ""; });
  });
}

function registerServiceWorker() {
  const status = document.getElementById("offline-status");
  if (!("serviceWorker" in navigator)) {
    status.textContent = "Version " + APP_VERSION + " · Offline mode not supported in this browser.";
    return;
  }
  navigator.serviceWorker.register("sw.js")
    .then(() => { status.textContent = "Version " + APP_VERSION + " · Ready to work offline."; })
    .catch((err) => { status.textContent = "Version " + APP_VERSION + " · Offline mode failed: " + err.message; });
}

loadData();
setupBackupButtons();
setupEvents();
render();
registerServiceWorker();
autoSync();
