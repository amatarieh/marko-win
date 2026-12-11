// Status page script for port 9022. No framework, no build step.
// The checks come from GET /v1/status, which calls each service once and keeps
// the answer for 30 seconds.

(function () {
  "use strict";

  var root = document.getElementById("services");
  var stamp = document.querySelector("[data-stamp]");
  if (!root) return;

  var WORDS = { up: "Up", down: "Down", degraded: "Degraded", unknown: "Unknown" };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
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

  function openLink(href) {
    var link = el("a", "row-link", "Open");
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
      var item = el("span", "sum sum-" + state);
      item.appendChild(el("span", "dot"));
      item.appendChild(document.createTextNode((Number(counts[state]) || 0) + " " + WORDS[state].toLowerCase()));
      line.appendChild(item);
    });

    return line;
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
    node.title = has ? "HTTP " + service.code : "No HTTP code";
    node.setAttribute("aria-label", has ? "HTTP " + service.code : "No HTTP code");
    return node;
  }

  function factsFor(service) {
    var facts = el("span", "row-facts");
    facts.appendChild(badge(stateOf(service.state)));
    facts.appendChild(codePill(service));
    return facts;
  }

  function description(service) {
    var when = clock(service.checkedAt);
    var bits = [];
    if (service.detail) bits.push(service.detail + ".");
    if (service.note) bits.push(service.note);
    if (when) bits.push("Last checked " + when + ".");
    return bits.length ? el("p", "row-desc", bits.join(" ")) : null;
  }

  function routeRow(route) {
    var item = el("li", "route");

    var head = el("div", "route-head");
    head.appendChild(el("span", "route-method", route.method));
    head.appendChild(el("span", "route-path", route.path));
    if (route.access) head.appendChild(el("span", "owner", route.access));
    item.appendChild(head);

    if (route.note) item.appendChild(el("p", "route-note", route.note));
    return item;
  }

  function groupRow(service) {
    var item = el("li", "group-item");
    var details = el("details", "group");

    var top = el("summary", "group-summary");
    var main = el("div", "row-main");
    var name = el("span", "row-name", service.name);
    main.appendChild(name);

    var facts = el("span", "row-facts");
    facts.appendChild(badge(stateOf(service.state)));
    facts.appendChild(el("span", "caret"));
    main.appendChild(facts);
    top.appendChild(main);
    details.appendChild(top);

    var body = el("div", "group-body");
    if (service.detail || service.note) {
      var when = clock(service.checkedAt);
      var bits = [];
      if (service.detail) bits.push(service.detail + ".");
      if (service.note) bits.push(service.note);
      if (when) bits.push("Last checked " + when + ".");
      body.appendChild(el("p", "group-note", bits.join(" ")));
    }

    var routes = Array.isArray(service.routes) ? service.routes : [];
    if (routes.length) {
      var list = el("ul", "routes");
      routes.forEach(function (route) {
        list.appendChild(routeRow(route));
      });
      body.appendChild(list);
    }

    if (service.link) {
      body.appendChild(openLink(service.link));
    }

    details.appendChild(body);
    item.appendChild(details);
    return item;
  }

  function serviceRow(service) {
    if (service.routes && service.routes.length) return groupRow(service);

    var item = el("li", "row");
    var main = el("div", "row-main");
    main.appendChild(el("span", "row-name", service.name));

    var facts = el("span", "row-facts");
    facts.appendChild(badge(stateOf(service.state)));
    facts.appendChild(codePill(service));
    if (service.link) facts.appendChild(openLink(service.link));
    main.appendChild(facts);
    item.appendChild(main);

    var desc = description(service);
    if (desc) item.appendChild(desc);
    return item;
  }

  function renderEmpty() {
    clear(root);
    root.setAttribute("aria-busy", "false");

    var box = el("div", "empty");
    box.appendChild(el("p", "empty-title", "No services are in the list."));
    box.appendChild(el("p", "empty-text", "The check list is empty. This page and its routes still work."));
    root.appendChild(box);

    if (stamp) stamp.textContent = "The list is empty.";
  }

  function renderError(error, onRetry) {
    clear(root);
    root.setAttribute("aria-busy", "false");

    var box = el("p", "notice notice-error");
    box.appendChild(el("strong", "notice-title", (error && error.message) || "The service list could not be read."));
    if (error && error.hint) box.appendChild(el("span", "notice-hint", error.hint));

    var retry = el("button", "retry", "Try again");
    retry.type = "button";
    retry.addEventListener("click", onRetry);
    box.appendChild(retry);
    root.appendChild(box);

    if (stamp) stamp.textContent = "The service list could not be read.";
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
        (when ? ". Checked " + when + ". Kept for 30 seconds." : ".");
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
          { message: "The page could not reach its own server.", hint: "Check the connection to this machine, then try again." },
          load,
        );
      });
  }

  load();
})();
