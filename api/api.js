// Status page script for port 9022. No framework, no build step.
// The list comes from api/apis.json, through GET /v1/status.

(function () {
  "use strict";

  var root = document.getElementById("services");
  var stamp = document.querySelector("[data-stamp]");
  if (!root) return;

  var LABELS = { up: "Up", down: "Down", unknown: "Unknown" };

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

  function serviceRow(service) {
    var item = el("li", "row");
    var main = el("div", "row-main");

    main.appendChild(el("span", "row-name", service.name));

    var facts = el("div", "facts facts-service");
    var state = service.state === "up" || service.state === "down" ? service.state : "unknown";
    var badge = el("span", "state state-" + state);
    badge.appendChild(el("span", "state-mark"));
    badge.appendChild(document.createTextNode(LABELS[state]));
    facts.appendChild(badge);

    if (service.link) {
      var link = el("a", "row-link", "Open");
      link.href = service.link;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      facts.appendChild(link);
    } else {
      facts.appendChild(el("span"));
    }

    main.appendChild(facts);
    item.appendChild(main);

    var when = clock(service.checkedAt);
    var bits = [];
    if (service.detail) bits.push(service.detail + ".");
    if (service.note) bits.push(service.note);
    if (when) bits.push("Last checked " + when + ".");
    if (bits.length) item.appendChild(el("p", "row-desc", bits.join(" ")));

    return item;
  }

  function renderEmpty() {
    clear(root);
    root.setAttribute("aria-busy", "false");

    var box = el("div", "empty");
    box.appendChild(el("p", "empty-title", "No APIs are running yet."));
    box.appendChild(el("p", "empty-text",
      "No API or service is in the list. When one is added to api/apis.json, it appears here with its status and the time of the last check."));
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

    var list = el("ul", "rows");
    services.forEach(function (service) {
      list.appendChild(serviceRow(service));
    });
    root.appendChild(list);

    if (stamp) {
      var when = clock(data.checkedAt);
      stamp.textContent =
        plural(services.length, "service", "services") +
        (when ? ". Checked " + when + "." : ".");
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
