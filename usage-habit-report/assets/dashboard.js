// Enhancements only. Every figure, table and link on the page works without
// this script: it keeps your place when you switch window or tool, sorts the
// task-mix table by a column, and remembers a light or dark choice.
(function () {
  "use strict";
  var root = document.documentElement;

  // Theme button. Without a stored choice, public pages open dark and the
  // local dashboard follows the system setting.
  var themeBtn = document.querySelector("[data-theme-toggle]");
  function theme() {
    var pinned = root.getAttribute("data-theme");
    if (pinned) return pinned;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  if (themeBtn) {
    var labelTheme = function () {
      themeBtn.textContent = theme() === "dark" ? "Light theme" : "Dark theme";
    };
    themeBtn.hidden = false;
    labelTheme();
    themeBtn.addEventListener("click", function () {
      var next = theme() === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try {
        localStorage.setItem("usage-theme", next);
      } catch (e) {}
      labelTheme();
    });
  }

  // Window and tool links load another document. Remember which section was
  // in view and how far down the viewport it sat, then put the same section
  // of the next page in the same place. Pages differ in height, so the
  // section is the anchor, not the pixel offset.
  var KEY = "usage-scroll";
  try {
    var saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
    sessionStorage.removeItem(KEY);
    if (saved && Date.now() - saved.at < 15000) {
      var target = document.getElementById(saved.id);
      if (target) {
        if ("scrollRestoration" in history) history.scrollRestoration = "manual";
        var top = target.getBoundingClientRect().top + window.scrollY - saved.offset;
        window.scrollTo({ left: 0, top: Math.max(0, top), behavior: "instant" });
      }
    }
  } catch (e) {}
  document.addEventListener("click", function (e) {
    var link = e.target.closest ? e.target.closest(".controls a") : null;
    if (!link || window.scrollY < 8) return;
    var sections = document.querySelectorAll("main > section[id]");
    var anchor = null;
    var line = window.innerHeight * 0.4;
    for (var i = 0; i < sections.length; i++) {
      if (sections[i].getBoundingClientRect().top <= line) anchor = sections[i];
    }
    if (!anchor) return;
    try {
      sessionStorage.setItem(
        KEY,
        JSON.stringify({
          id: anchor.id,
          offset: anchor.getBoundingClientRect().top,
          at: Date.now(),
        })
      );
    } catch (e2) {}
  });

  // Task mix: sort the models by any column. Resting the pointer on a header,
  // focusing it, or pressing it sorts by that column, largest first. The
  // table is already sorted by requests, so it reads correctly untouched.
  var table = document.querySelector("table.mix");
  if (table && table.tBodies.length) {
    var body = table.tBodies[0];
    var heads = table.querySelectorAll("th[data-sort]");
    var status = document.createElement("p");
    status.className = "sr";
    status.setAttribute("aria-live", "polite");
    table.parentNode.parentNode.insertBefore(status, table.parentNode.nextSibling);
    var value = function (row, col) {
      return parseFloat(row.cells[col].getAttribute("data-v")) || 0;
    };
    var sortBy = function (th) {
      if (th.getAttribute("aria-sort")) return;
      var col = th.cellIndex;
      var rows = Array.prototype.slice.call(body.rows);
      rows.sort(function (a, b) {
        return value(b, col) - value(a, col) || value(b, 1) - value(a, 1);
      });
      rows.forEach(function (row) {
        body.appendChild(row);
        for (var c = 1; c < row.cells.length; c++) {
          row.cells[c].classList.toggle("sorted", c === col && col !== 1);
        }
      });
      for (var h = 0; h < heads.length; h++) heads[h].removeAttribute("aria-sort");
      th.setAttribute("aria-sort", "descending");
      status.textContent = "Models sorted by " + th.getAttribute("data-name") + ".";
    };
    Array.prototype.forEach.call(heads, function (th) {
      var label = th.querySelector(".sort");
      var name = label.textContent;
      th.setAttribute("data-name", name);
      var button = document.createElement("button");
      button.type = "button";
      button.className = "sort";
      button.textContent = name;
      button.title = "Sort models by " + name;
      label.parentNode.replaceChild(button, label);
      var dwell = null;
      button.addEventListener("click", function () {
        sortBy(th);
      });
      button.addEventListener("focus", function () {
        sortBy(th);
      });
      // A short dwell, so crossing the header row on the way to a cell does
      // not reshuffle the table.
      th.addEventListener("pointerenter", function (e) {
        if (e.pointerType !== "mouse") return;
        dwell = setTimeout(function () {
          sortBy(th);
        }, 220);
      });
      th.addEventListener("pointerleave", function () {
        clearTimeout(dwell);
      });
    });
  }
})();
