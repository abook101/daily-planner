// Daily Planner: the Calendar screen (calendar icon on Today).
//
// A month grid. Each day shows small dots for what's on it: green = training,
// blue = study, yellow = chores done, purple = a reminder. Tap a day to open it on the Today
// screen: past days can be fixed there, future days are a preview. The rules are in
// js/calendar.js (tested in tests/calendar.test.js).
//
// Loaded after reminders.js and before app.js; uses h(), fill(), store, ui, today() from app.js
// only when a function runs.
"use strict";

const isCalendarView = () => location.hash === "#calendar";

function renderCalendar() {
  const month = ui.calMonth || CAL.monthOf(viewDay());
  ui.calMonth = month;
  const data = store.get();
  const weeks = CAL.monthGrid(month);
  const dates = weeks.flat().map((c) => c.date);
  const marks = CAL.dayMarks(data, dates);
  const now = today(), shown = viewDay();

  const cell = (c) => {
    const m = marks[c.date];
    const dot = (cls, on) => on ? h("span", { class: "dot " + cls }) : null;
    return h("button", {
      type: "button",
      class: "cal-day" + (c.inMonth ? "" : " out") + (c.date === now ? " is-today" : "") + (c.date === shown ? " is-shown" : "") + (m.holiday ? " is-holiday" : ""),
      "data-action": "cal-pick", "data-date": c.date,
      "aria-label": CAL.longDate(c.date) + (c.date === now ? " (today)" : ""),
    }, h("span", { class: "cal-num" }, String(Number(c.date.slice(8)))),
      h("span", { class: "dots" }, dot("d-train", m.training), dot("d-study", m.study), dot("d-chore", m.chores), dot("d-rem", m.reminders)));
  };

  fill("calendar-main",
    h("section", { class: "card" },
      h("div", { class: "cal-head" },
        h("button", { type: "button", class: "secondary", "data-action": "cal-prev", "aria-label": "Previous month" }, "‹"),
        h("h2", {}, CAL.monthTitle(month)),
        h("button", { type: "button", class: "secondary", "data-action": "cal-next", "aria-label": "Next month" }, "›")),
      h("div", { class: "cal-grid cal-weekdays" }, CAL.WEEKDAYS_SHORT.map((w) => h("span", {}, w))),
      h("div", { class: "cal-grid" }, weeks.flat().map(cell)),
      h("div", { class: "cal-legend small muted" },
        h("span", {}, h("span", { class: "dot d-train" }), " training"),
        h("span", {}, h("span", { class: "dot d-study" }), " study"),
        h("span", {}, h("span", { class: "dot d-chore" }), " chores"),
        h("span", {}, h("span", { class: "dot d-rem" }), " reminder"),
        h("span", {}, h("span", { class: "dot-box" }), " holiday")),
      h("div", { class: "btn-row" },
        h("button", { type: "button", "data-action": "day-today" }, "Go to today"))));
}
