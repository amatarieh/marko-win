// Status page script for port 9022. No framework, no build step.
// The checks come from GET /v1/status, which calls each service once and keeps
// the answer for 30 seconds.

(function () {
  "use strict";

  var root = document.getElementById("services");
  var stamp = document.querySelector("[data-stamp]");
  if (!root) return;

  var WORDS = { up: "up", down: "down", degraded: "degraded", unknown: "unknown" };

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
    var node = el("span", "badge badge-" + state);
    node.appendChild(el("span", "badge-dot"));
    node.appendChild(document.createTextNode(WORDS[state]));
    return node;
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

  function openLink(href) {
    var link = el("a", "row-link", "open");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function summaryLine(data) {
    var counts = data.summary || {};
    var line = el("p", "summary");
    line.appendChild(el("span", "summary-total", plural(Number(counts.total) || 0, "service", "services")));

    ["up", "degraded", "down", "unknown"].forEach(function (state) {
      var item = el("span", "sum-pill sum-" + state, (Number(counts[state]) || 0) + " " + WORDS[state]);
      line.appendChild(item);
    });

    return line;
  }

  function serviceRow(service) {
    var item = el("li", "row");
    var main = el("div", "row-main");
    main.appendChild(el("span", "row-name", lower(service.name)));

    var facts = el("span", "row-facts");
    facts.appendChild(badge(stateOf(service.state)));
    facts.appendChild(codePill(service));
    facts.appendChild(checkedPill(service));
    if (service.link) facts.appendChild(openLink(service.link));
    main.appendChild(facts);
    item.appendChild(main);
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

  function load() {
    root.setAttribute("aria-busy", "true");

    fetch("/v1/status", { headers: { Accept: "application/json" }, cache: "no-store" })
      .then(function (response) {
        return response.json().then(function (data) {
          return { status: response.status, data: data };
        });
      })
      .then(function (result) {
        var data = result.data || {};
        if (data.ok === false) {
          renderError(data.error, load);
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

  load();
})();
