// Status page script for port 9022. No framework, no build step.
// The checks come from GET /v1/status, which calls each service once and keeps
// the answer for 30 seconds. One row opens at a time; its details come from
// GET /v1/services/<key> only when it is opened.

(function () {
  "use strict";

  var root = document.getElementById("services");
  var stamp = document.querySelector("[data-stamp]");
  if (!root) return;

  var WORDS = { up: "up", down: "down", degraded: "degraded", unknown: "unknown" };
  var openRow = null;
  var altCount = 0;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function lower(text) {
    return String(text === undefined || text === null ? "" : text).toLowerCase();
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function clock(value) {
    var date = new Date(value);
    if (!value || isNaN(date.getTime())) return null;
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(date);
  }

  function plural(count, one, many) {
    return count + " " + (count === 1 ? one : many);
  }

  function stateOf(value) {
    return WORDS[value] ? value : "unknown";
  }

  function badge(state) {
    return el("span", "badge badge-" + state, WORDS[state]);
  }

  function codeClass(code) {
    if (typeof code !== "number") return "none";
    if (code >= 200 && code < 300) return "ok";
    if (code >= 300 && code < 400) return "warn";
    if (code >= 400) return "bad";
    return "none";
  }

  function codePill(service) {
    var has = typeof service.code === "number";
    var node = el("span", "code-pill code-" + codeClass(service.code), has ? String(service.code) : "–");
    node.title = has ? "http " + service.code : "no http code";
    node.setAttribute("aria-label", has ? "http " + service.code : "no http code");
    return node;
  }

  function checkedPill(service) {
    var when = clock(service.checkedAt);
    var node = el("span", "checked-pill", when ? "checked " + when : "checked –");
    node.title = when ? "checked at " + when : "no checked time";
    return node;
  }

  function summaryLine(data) {
    var counts = data.summary || {};
    var line = el("p", "summary");
    line.appendChild(el("span", "summary-total", plural(Number(counts.total) || 0, "service", "services")));

    ["up", "degraded", "down", "unknown"].forEach(function (state) {
      line.appendChild(el("span", "sum-pill sum-" + state, (Number(counts[state]) || 0) + " " + WORDS[state]));
    });

    return line;
  }

  function renderFields(panel, detail) {
    clear(panel);
    var list = el("dl", "detail-list");
    (detail.fields || []).forEach(function (field) {
      list.appendChild(el("dt", null, lower(field.label)));
      list.appendChild(el("dd", null, lower(field.value)));
    });
    panel.appendChild(list);
  }

  function loadDetail(service, panel) {
    clear(panel);
    panel.appendChild(el("p", "detail-note", "loading…"));

    fetch("/v1/services/" + encodeURIComponent(service.key), {
      headers: { Accept: "application/json" },
      cache: "no-store",
    })
      .then(function (response) {
        return response.json();
      })
      .then(function (data) {
        if (!data || data.ok === false || !data.service) {
          clear(panel);
          panel.appendChild(el("p", "detail-note", "the details could not be read."));
          return;
        }
        renderFields(panel, data.service);
      })
      .catch(function () {
        clear(panel);
        panel.appendChild(el("p", "detail-note", "the details could not be read."));
      });
  }

  function closeRow(item) {
    var button = item.querySelector(".row-main");
    var panel = item.querySelector(".detail");
    item.classList.remove("is-open");
    if (button) button.setAttribute("aria-expanded", "false");
    if (panel) panel.hidden = true;
  }

  function toggleRow(item, service) {
    if (openRow === item) {
      closeRow(item);
      openRow = null;
      return;
    }
    if (openRow) closeRow(openRow);
    openRow = item;
    item.classList.add("is-open");
    var button = item.querySelector(".row-main");
    var panel = item.querySelector(".detail");
    if (button) button.setAttribute("aria-expanded", "true");
    if (panel) {
      panel.hidden = false;
      loadDetail(service, panel);
    }
  }

  function serviceRow(service) {
    var item = el("li", "row");
    var id = "detail-" + lower(service.key).replace(/[^a-z0-9-]/g, "-");
    var button = el("button", "row-main");
    button.type = "button";
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", id);
    button.appendChild(el("span", "row-name", lower(service.name)));

    var facts = el("span", "row-facts");
    facts.appendChild(badge(stateOf(service.state)));
    facts.appendChild(codePill(service));
    facts.appendChild(checkedPill(service));
    button.appendChild(facts);

    var panel = el("div", "detail");
    panel.id = id;
    panel.hidden = true;

    button.addEventListener("click", function () {
      toggleRow(item, service);
    });

    item.appendChild(button);
    item.appendChild(panel);
    return item;
  }

  function renderEmpty() {
    clear(root);
    root.setAttribute("aria-busy", "false");

    var box = el("div", "empty");
    box.appendChild(el("p", "empty-title", "no services are in the list."));
    box.appendChild(el("p", "empty-text", "the check list is empty. this page and its routes still work."));
    root.appendChild(box);

    if (stamp) stamp.textContent = "the list is empty.";
  }

  function renderError(error, onRetry) {
    clear(root);
    root.setAttribute("aria-busy", "false");

    var box = el("p", "notice notice-error");
    box.appendChild(el("strong", "notice-title", lower((error && error.message) || "the service list could not be read.")));
    if (error && error.hint) box.appendChild(el("span", "notice-hint", lower(error.hint)));

    var retry = el("button", "retry", "try again");
    retry.type = "button";
    retry.addEventListener("click", onRetry);
    box.appendChild(retry);
    root.appendChild(box);

    if (stamp) stamp.textContent = "the service list could not be read.";
  }

  function render(data) {
    var services = Array.isArray(data.services) ? data.services : [];

    if (!services.length) {
      renderEmpty();
      return;
    }

    clear(root);
    openRow = null;
    root.setAttribute("aria-busy", "false");

    root.appendChild(summaryLine(data));

    var list = el("ul", "rows");
    services.forEach(function (service) {
      list.appendChild(serviceRow(service));
    });
    root.appendChild(list);

    if (stamp) {
      var when = clock(data.checkedAt);
      stamp.textContent =
        plural(services.length, "service", "services") +
        (when ? ". checked " + when + ". kept for 30 seconds." : ".");
    }
  }

  function setupAltViewer() {
    var images = document.querySelectorAll("img[alt]");
    Array.prototype.forEach.call(images, function (image) {
      if (!image.alt || image.closest(".alt-wrap")) return;
      altCount += 1;
      var wrap = el("span", "alt-wrap");
      image.parentNode.insertBefore(wrap, image);
      wrap.appendChild(image);

      var tag = el("span", "alt-tag", "alt");
      tag.tabIndex = 0;
      var pop = el("span", "alt-pop", lower(image.alt));
      pop.id = "alt-pop-" + altCount;
      pop.setAttribute("role", "tooltip");
      tag.setAttribute("aria-describedby", pop.id);
      wrap.appendChild(tag);
      wrap.appendChild(pop);
    });
  }

  function load() {
    root.setAttribute("aria-busy", "true");

    fetch("/v1/status", { headers: { Accept: "application/json" }, cache: "no-store" })
      .then(function (response) {
        return response.json();
      })
      .then(function (data) {
        if (!data || data.ok === false) {
          renderError(data ? data.error : null, load);
          return;
        }
        render(data);
      })
      .catch(function () {
        renderError(
          { message: "the page could not reach its own server.", hint: "check the connection to this machine, then try again." },
          load,
        );
      });
  }

  setupAltViewer();
  load();
})();
