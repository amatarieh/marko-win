// API index for api.marko.win. It reads /v1/status (the same live checks as the
// status page) and shows one row for each API. The row detail reads
// /v1/services/<key>. No route data is copied into this script.

(function () {
  "use strict";

  var root = document.getElementById("apis");
  var stamp = document.querySelector("[data-stamp]");
  var countNode = document.querySelector("[data-count]");
  if (!root) return;

  var WORDS = { up: "up", down: "down", degraded: "degraded", unknown: "unknown" };
  var STATE_TIPS = {
    up: "the check result: up means the api answered and is healthy",
    down: "the check result: down means the check failed or did not answer in time",
    degraded: "the check result: degraded means the answer was slow or only part worked",
    unknown: "the check result: unknown means the check could not be made",
  };
  var LABEL_TIPS = {
    "base url": "the public base address of this api",
    account: "the accounts this api reads",
    "rate limit left": "the github requests left in this hour",
    status: "the live status page for every service",
    "public url": "the public address of this service",
    port: "the local port this service listens on",
    process: "the windows service behind this site",
    uptime: "how long this node process has run",
    "latest event": "the most recent alert event",
    product: "the product name this service runs",
    route: "a route this api serves",
  };

  var openRow = null;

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

  function withTip(node, text) {
    return window.OverlayTips.tip(node, text);
  }

  function badge(state) {
    return withTip(el("span", "badge badge-" + state, WORDS[state]), STATE_TIPS[state]);
  }

  function checkedPill(service) {
    var when = clock(service.checkedAt);
    return withTip(
      el("span", "checked-pill", when ? "checked " + when : "checked –"),
      "the time of the last check",
    );
  }

  function field(label, value, tip) {
    var dt = withTip(el("dt", null, label), tip);
    var dd = el("dd");
    if (typeof value === "string") dd.textContent = value;
    else dd.appendChild(value);
    return [dt, dd];
  }

  function detailLink(url, text) {
    var link = el("a", "detail-link", text);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function renderDetail(panel, detail) {
    clear(panel);
    var fields = Array.isArray(detail.fields) ? detail.fields : [];
    function valueOf(label) {
      var found = fields.find(function (item) {
        return lower(item.label) === label;
      });
      return found ? String(found.value) : "–";
    }

    var list = el("dl", "detail-list");
    if (detail.key === "github") {
      var base = valueOf("base url");
      field("base url", base === "–" ? base : detailLink(base, base), LABEL_TIPS["base url"]).forEach(function (node) {
        list.appendChild(node);
      });
      field("account", valueOf("account"), LABEL_TIPS.account).forEach(function (node) {
        list.appendChild(node);
      });
      field("rate limit left", valueOf("rate limit left"), LABEL_TIPS["rate limit left"]).forEach(function (node) {
        list.appendChild(node);
      });
    } else {
      fields.forEach(function (item) {
        var label = lower(item.label);
        if (label === "route" || label === "answer" || label === "last checked") return;
        var value = String(item.value);
        field(label, item.href ? detailLink(item.href, value) : value, LABEL_TIPS[label]).forEach(function (node) {
          list.appendChild(node);
        });
      });
    }
    field("status", detailLink("https://status.marko.win", "status.marko.win"), LABEL_TIPS.status).forEach(function (node) {
      list.appendChild(node);
    });
    panel.appendChild(list);

    var routes = fields.filter(function (item) {
      return lower(item.label) === "route";
    });
    var block = el("div", "api-routes-block");
    block.appendChild(withTip(el("p", "api-detail-label", "routes"), "every route this api serves"));
    var routeList = el("ul", "api-routes");
    routes.forEach(function (item) {
      var line = el("li", "api-route-line");
      line.appendChild(el("span", "route-method", item.method || "GET"));
      line.appendChild(el("code", "api-route-path", lower(item.value)));
      routeList.appendChild(line);
    });
    if (!routes.length) routeList.appendChild(el("li", "api-route-line", "–"));
    block.appendChild(routeList);
    panel.appendChild(block);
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
        renderDetail(panel, data.service);
        window.OverlayTips.bind(panel);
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
    window.OverlayTips.hide();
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

  function apiRow(service) {
    var item = el("li", "row");
    var id = "api-detail-" + lower(service.key).replace(/[^a-z0-9-]/g, "-");
    var button = el("div", "row-main");
    button.setAttribute("role", "button");
    button.tabIndex = 0;
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", id);

    var text = el("span", "row-text");
    var name = lower(service.name);
    text.appendChild(withTip(el("span", "row-name", name), "open or close the details for " + name));
    text.appendChild(el("span", "row-summary", lower(service.note || "an api on this machine.")));
    button.appendChild(text);

    var facts = el("span", "row-facts");
    facts.appendChild(badge(stateOf(service.state)));
    facts.appendChild(checkedPill(service));
    button.appendChild(facts);

    var panel = el("div", "detail");
    panel.id = id;
    panel.hidden = true;

    button.addEventListener("click", function () {
      toggleRow(item, service);
    });
    button.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggleRow(item, service);
    });

    item.appendChild(button);
    item.appendChild(panel);
    return item;
  }

  function renderError(error, onRetry) {
    clear(root);
    root.setAttribute("aria-busy", "false");
    if (countNode) countNode.textContent = "– apis";

    var box = el("p", "notice notice-error");
    box.appendChild(el("strong", "notice-title", lower((error && error.message) || "the api list could not be read.")));
    if (error && error.hint) box.appendChild(el("span", "notice-hint", lower(error.hint)));

    var retry = el("button", "retry", "try again");
    retry.type = "button";
    retry.addEventListener("click", onRetry);
    box.appendChild(retry);
    root.appendChild(box);
    if (stamp) stamp.textContent = "the api list could not be read.";
  }

  function render(data) {
    var services = Array.isArray(data.services) ? data.services : [];
    var apis = services.filter(function (service) {
      return service.key === "github" || service.key === "markowin" || service.key === "alerts";
    });

    if (!apis.length) {
      clear(root);
      root.setAttribute("aria-busy", "false");
      if (countNode) countNode.textContent = "0 apis";
      var box = el("div", "empty");
      box.appendChild(el("p", "empty-title", "no apis are listed."));
      box.appendChild(el("p", "empty-text", "the api routes still work. the list fills when an api is added."));
      root.appendChild(box);
      if (stamp) stamp.textContent = "the list is empty.";
      return;
    }

    clear(root);
    window.OverlayTips.hide();
    openRow = null;
    root.setAttribute("aria-busy", "false");
    if (countNode) countNode.textContent = plural(apis.length, "api", "apis");

    var list = el("ul", "rows");
    apis.forEach(function (service) {
      list.appendChild(apiRow(service));
    });
    root.appendChild(list);

    if (stamp) {
      var when = clock(data.checkedAt);
      stamp.textContent = when ? "checked " + when + "." : "checked –.";
    }
    window.OverlayTips.bind(root);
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

  window.OverlayTips.bind(document);
  load();
})();
