// Status page script for port 9022. No framework, no build step.
// The checks come from GET /v1/status, which calls each service once and keeps
// the answer for 30 seconds. One row opens at a time; its details come from
// GET /v1/services/<key> only when it is opened.

(function () {
  "use strict";

  var root = document.getElementById("services");
  var stamp = document.querySelector("[data-stamp]");
  var countNode = document.querySelector("[data-count]");
  if (!root) return;

  var WORDS = { up: "up", down: "down", degraded: "degraded", unknown: "unknown" };
  var STATE_TIPS = {
    up: "the check result: up means the service answered and is healthy",
    down: "the check result: down means the check failed or did not answer in time",
    degraded: "the check result: degraded means the answer was slow or only part worked",
    unknown: "the check result: unknown means the check could not be made",
  };
  var LABEL_TIPS = {
    answer: "the answer time and http code from the last check",
    "last checked": "the local time of the last check",
    "base url": "the public base address of this api",
    route: "a route this api serves",
    account: "the accounts this api reads",
    "rate limit left": "the github requests left in this hour",
    "last failure": "the last github error, or a dash when there was none",
  };

  var openRow = null;
  var tipNode = null;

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
    node.setAttribute("data-tip", lower(text));
    return node;
  }

  function ensureTip() {
    if (tipNode) return tipNode;
    tipNode = el("div", "page-tip");
    tipNode.id = "page-tip";
    tipNode.setAttribute("role", "tooltip");
    document.body.appendChild(tipNode);
    return tipNode;
  }

  function hideTip() {
    if (tipNode) tipNode.classList.remove("is-on");
  }

  function showTip(node) {
    var text = lower(node.getAttribute("data-tip"));
    if (!text) return;
    var tip = ensureTip();
    tip.textContent = text;
    tip.classList.add("is-on");

    var rect = node.getBoundingClientRect();
    var gap = 8;
    var margin = 8;
    var width = tip.offsetWidth;
    var height = tip.offsetHeight;
    var left = rect.left + rect.width / 2 - width / 2;
    left = Math.min(Math.max(left, margin), window.innerWidth - width - margin);

    var top = rect.bottom + gap;
    var above = false;
    if (top + height > window.innerHeight - margin) {
      var up = rect.top - height - gap;
      if (up >= margin) {
        top = up;
        above = true;
      } else {
        top = Math.min(top, window.innerHeight - height - margin);
      }
    }

    var arrowX = rect.left + rect.width / 2 - left;
    arrowX = Math.min(Math.max(arrowX, 10), width - 10);
    tip.style.setProperty("--arrow-x", arrowX + "px");
    tip.classList.toggle("is-above", above);
    tip.style.left = left + "px";
    tip.style.top = top + "px";
  }

  // One overlay for every image and every text element with data-tip. The
  // element is focusable; hover or focus shows the same words to the eye and
  // to a screen reader through aria-describedby.
  function bindTips(scope) {
    ensureTip();
    var nodes = (scope || document).querySelectorAll("[data-tip]");
    Array.prototype.forEach.call(nodes, function (node) {
      if (node.dataset.tipBound) return;
      node.dataset.tipBound = "1";
      node.classList.add("tip-anchor");
      if (!node.hasAttribute("tabindex") && !/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/i.test(node.tagName)) {
        node.tabIndex = 0;
      }
      node.setAttribute("aria-describedby", "page-tip");
      node.addEventListener("mouseenter", function () {
        showTip(node);
      });
      node.addEventListener("mouseleave", hideTip);
      node.addEventListener("focus", function () {
        showTip(node);
      });
      node.addEventListener("blur", hideTip);
    });
  }

  function badge(state) {
    return withTip(el("span", "badge badge-" + state, WORDS[state]), STATE_TIPS[state]);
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
    return withTip(node, "the http answer code from the last check");
  }

  function checkedPill(service) {
    var when = clock(service.checkedAt);
    var node = el("span", "checked-pill", when ? "checked " + when : "checked –");
    node.title = when ? "checked at " + when : "no checked time";
    return withTip(node, "the time of the last check");
  }

  function summaryLine(data) {
    var counts = data.summary || {};
    var line = el("p", "summary");

    ["up", "degraded", "down", "unknown"].forEach(function (state) {
      var count = Number(counts[state]) || 0;
      line.appendChild(
        withTip(
          el("span", "sum-pill sum-" + state, count + " " + WORDS[state]),
          "services that are " + WORDS[state],
        ),
      );
    });

    return line;
  }

  function renderFields(panel, detail) {
    clear(panel);
    var list = el("dl", "detail-list");
    (detail.fields || []).forEach(function (field) {
      var label = lower(field.label);
      list.appendChild(withTip(el("dt", null, label), LABEL_TIPS[label] || "a detail about this service"));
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
        bindTips(panel);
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
    hideTip();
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
    var button = el("div", "row-main");
    button.setAttribute("role", "button");
    button.tabIndex = 0;
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", id);

    var name = lower(service.name);
    button.appendChild(withTip(el("span", "row-name", name), "open or close the details for " + name));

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
    button.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggleRow(item, service);
    });

    item.appendChild(button);
    item.appendChild(panel);
    return item;
  }

  function renderEmpty() {
    clear(root);
    root.setAttribute("aria-busy", "false");
    if (countNode) countNode.textContent = "0 services";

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
    hideTip();
    openRow = null;
    root.setAttribute("aria-busy", "false");

    if (countNode) countNode.textContent = plural(services.length, "service", "services");
    root.appendChild(summaryLine(data));

    var list = el("ul", "rows");
    services.forEach(function (service) {
      list.appendChild(serviceRow(service));
    });
    root.appendChild(list);

    if (stamp) {
      var when = clock(data.checkedAt);
      stamp.textContent = when ? "checked " + when + "." : "checked –.";
    }

    bindTips(root);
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

  bindTips(document);
  load();
})();
