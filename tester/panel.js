// Test panel script. It reads and writes /api/overrides only. It never calls
// a service, the tunnel or GitHub.

(function () {
  "use strict";

  var listNode = document.getElementById("services");
  var note = document.getElementById("panel-note");
  var logout = document.getElementById("logout");
  if (!listNode) return;

  var csrf = "";
  var built = false;
  var busy = false;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function setNote(text) {
    if (note) note.textContent = text;
  }

  function redirectToLogin() {
    window.location.href = "/login";
  }

  function request(path, options) {
    var settings = options || {};
    settings.headers = Object.assign(
      { Accept: "application/json" },
      settings.body ? { "Content-Type": "application/json" } : {},
      csrf ? { "x-csrf": csrf } : {},
      settings.headers || {},
    );
    settings.credentials = "same-origin";
    return fetch(path, settings).then(function (response) {
      if (response.status === 401) {
        redirectToLogin();
        throw new Error("signed out");
      }
      return response.json().then(function (data) {
        if (!response.ok || !data || data.ok === false) {
          throw new Error((data && data.error && data.error.message) || "the request failed.");
        }
        return data;
      });
    });
  }

  function cardFor(service) {
    var card = el("article", "force-card");
    card.setAttribute("data-key", service.key);

    var head = el("div", "force-head");
    head.appendChild(el("h2", "force-name", service.name));
    var current = el("span", "force-current", "no override");
    head.appendChild(current);
    card.appendChild(head);

    var buttons = el("div", "force-buttons");
    ["up", "degraded", "down", "unknown"].forEach(function (state) {
      var button = el("button", "state-button state-" + state, state);
      button.type = "button";
      button.setAttribute("data-state", state);
      button.addEventListener("click", function () {
        force(service, state, card);
      });
      buttons.appendChild(button);
    });
    card.appendChild(buttons);

    var controls = el("div", "force-controls");
    var label = el("label", "field-label", "seconds");
    label.setAttribute("for", "seconds-" + service.key);
    var input = el("input", "field-input force-seconds");
    input.id = "seconds-" + service.key;
    input.type = "number";
    input.min = "1";
    input.max = "86400";
    input.step = "1";
    input.value = "30";
    var stop = el("button", "button button-quiet force-stop", "stop");
    stop.type = "button";
    stop.addEventListener("click", function () {
      clear(service, card);
    });
    controls.appendChild(label);
    controls.appendChild(input);
    controls.appendChild(stop);
    card.appendChild(controls);

    var line = el("p", "force-line");
    line.hidden = true;
    card.appendChild(line);

    card._input = input;
    card._current = current;
    card._line = line;
    return card;
  }

  function render(data) {
    if (data.csrf) csrf = data.csrf;
    if (!built) {
      listNode.textContent = "";
      (data.services || []).forEach(function (service) {
        listNode.appendChild(cardFor(service));
      });
      built = true;
    }

    (data.services || []).forEach(function (service) {
      var card = listNode.querySelector('[data-key="' + service.key + '"]');
      if (!card) return;
      if (service.forced) {
        card._current.textContent = "forced " + service.state;
        card._line.hidden = false;
        card._line.textContent = service.name + " · " + service.state + " · " + service.remaining + " s left";
      } else {
        card._current.textContent = "no override";
        card._line.hidden = true;
        card._line.textContent = "";
      }
    });

    setNote("changes are temporary. the status page reads them from the shared data file.");
  }

  function load() {
    request("/api/overrides")
      .then(render)
      .catch(function (error) {
        if (error.message !== "signed out") setNote(error.message);
      });
  }

  function force(service, state, card) {
    if (busy) return;
    var seconds = Math.floor(Number(card._input.value));
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 86400) {
      setNote("choose 1 to 86400 seconds.");
      return;
    }
    busy = true;
    request("/api/force", {
      method: "POST",
      body: JSON.stringify({ key: service.key, state: state, seconds: seconds }),
    })
      .then(render)
      .catch(function (error) {
        if (error.message !== "signed out") setNote(error.message);
      })
      .finally(function () {
        busy = false;
      });
  }

  function clear(service, card) {
    if (busy) return;
    busy = true;
    request("/api/clear", {
      method: "POST",
      body: JSON.stringify({ key: service.key }),
    })
      .then(render)
      .catch(function (error) {
        if (error.message !== "signed out") setNote(error.message);
      })
      .finally(function () {
        busy = false;
      });
  }

  if (logout) {
    logout.addEventListener("click", function () {
      if (!csrf) return;
      request("/api/logout", { method: "POST", body: "{}" })
        .then(function () {
          redirectToLogin();
        })
        .catch(function () {
          redirectToLogin();
        });
    });
  }

  window.OverlayTips.bind(document);
  load();
  window.setInterval(load, 1000);
})();
