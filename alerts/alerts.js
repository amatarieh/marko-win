// The alerts page. All values arrive as text from the server; nothing here
// builds markup from a URL or a message. Keep the labels lowercase.

(function () {
  "use strict";

  var csrf = "";
  var cfg = null;
  var kinds = [];
  var history = [];
  var pushCount = 0;
  var vapidKey = "";
  var busy = false;

  var channelList = document.getElementById("channel-list");
  var historyList = document.getElementById("history-list");
  var statusLine = document.getElementById("page-status");
  var testResult = document.getElementById("test-result");
  var thresholdResult = document.getElementById("threshold-result");

  function text(value) {
    return document.createTextNode(value === null || value === undefined ? "" : String(value));
  }

  function el(tag, className) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function setStatus(message) {
    if (statusLine) statusLine.textContent = message;
  }

  function setResult(node, message) {
    if (node) node.textContent = message;
  }

  function goLogin() {
    window.location.assign("/login");
  }

  function api(path, body) {
    var options = {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "x-csrf": csrf },
      body: JSON.stringify(body || {}),
    };
    return fetch(path, options).then(function (response) {
      if (response.status === 401) {
        goLogin();
        throw new Error("sign in again.");
      }
      return response.json().catch(function () {
        return { ok: false, error: { message: "the server did not answer." } };
      }).then(function (data) {
        if (!response.ok || !data.ok) {
          throw new Error((data.error && data.error.message) || "the request failed.");
        }
        return data;
      });
    });
  }

  function load() {
    return fetch("/api/overview", { credentials: "same-origin" })
      .then(function (response) {
        if (response.status === 401) {
          goLogin();
          throw new Error("sign in again.");
        }
        if (!response.ok) throw new Error("the settings could not be read.");
        return response.json();
      })
      .then(function (data) {
        csrf = data.csrf;
        cfg = data.config;
        kinds = data.eventKinds || [];
        history = data.history || [];
        pushCount = data.pushCount || 0;
        vapidKey = data.vapidPublicKey || "";
        renderChannels();
        renderThresholds(data.thresholds);
        renderHistory();
        setStatus("signed in. " + pushCount + " browser subscription" + (pushCount === 1 ? "" : "s") + ".");
      })
      .catch(function (error) {
        setStatus(error.message || "the settings could not be read.");
      });
  }

  function renderThresholds(thresholds) {
    if (!thresholds) return;
    var fields = {
      diskFreePercent: "disk-free",
      memoryPercent: "memory-high",
      cpuPercent: "cpu-high",
      cpuSustainedSeconds: "cpu-sustained",
    };
    Object.keys(fields).forEach(function (key) {
      var input = document.getElementById(fields[key]);
      if (input) input.value = thresholds[key];
    });
  }

  function makeSwitch(name, checked) {
    var label = el("label", "switch");
    var input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(checked);
    input.setAttribute("data-enabled", name);
    label.appendChild(input);
    label.appendChild(text("enabled"));
    return label;
  }

  function field(labelText, input) {
    var wrap = el("div", "alert-field");
    var label = el("label", "field-label");
    label.appendChild(text(labelText));
    if (input.id) label.setAttribute("for", input.id);
    wrap.appendChild(label);
    wrap.appendChild(input);
    return wrap;
  }

  function urlInput(id, channel, placeholder) {
    var input = document.createElement("input");
    input.className = "field-input";
    input.id = id;
    input.type = "url";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = placeholder || "https://...";
    input.setAttribute("data-url", channel);
    return input;
  }

  function note(message) {
    var node = el("p", "alert-note");
    node.appendChild(text(message));
    return node;
  }

  function kindGrid(channel, selected) {
    var fieldset = el("fieldset", "kind-fieldset");
    var legend = document.createElement("legend");
    legend.className = "field-label";
    legend.appendChild(text("events"));
    fieldset.appendChild(legend);
    var grid = el("div", "kind-grid");
    kinds.forEach(function (item) {
      var label = el("label", "kind-item");
      var input = document.createElement("input");
      input.type = "checkbox";
      input.value = item.key;
      input.checked = selected.indexOf(item.key) >= 0;
      input.setAttribute("data-kind", channel);
      label.appendChild(input);
      label.appendChild(text(item.label));
      grid.appendChild(label);
    });
    fieldset.appendChild(grid);
    return fieldset;
  }

  function channelCard(name) {
    var channel = cfg[name];
    var card = el("div", "channel-card");
    card.setAttribute("data-channel", name);

    var head = el("div", "channel-head");
    var title = el("h3", "channel-name");
    title.appendChild(text(name === "push" ? "browser push" : name));
    head.appendChild(title);
    head.appendChild(makeSwitch(name, channel.enabled));
    card.appendChild(head);

    if (name === "push") {
      card.appendChild(note(pushCount + " browser subscription" + (pushCount === 1 ? "" : "s") + " saved. push works while this page is closed."));
      var pushRow = el("div", "alert-actions");
      var subscribe = el("button", "button button-quiet");
      subscribe.type = "button";
      subscribe.id = "subscribe-push";
      subscribe.appendChild(text("subscribe this browser"));
      subscribe.addEventListener("click", subscribePush);
      var test = el("button", "button button-quiet");
      test.type = "button";
      test.setAttribute("data-test", "push");
      test.appendChild(text("test push"));
      pushRow.appendChild(subscribe);
      pushRow.appendChild(test);
      card.appendChild(pushRow);
    }

    if (name === "discord") {
      var placeholder = channel.url || "https://discord.com/api/webhooks/...";
      card.appendChild(field("webhook url", urlInput("discord-url", "discord", placeholder)));
      card.appendChild(note(channel.urlSaved ? "saved url: " + channel.url + ". leave the field empty to keep it." : "no url saved."));
      var discordTest = el("button", "button button-quiet");
      discordTest.type = "button";
      discordTest.setAttribute("data-test", "discord");
      discordTest.appendChild(text("test discord"));
      card.appendChild(discordTest);
    }

    if (name === "webhook") {
      var placeholderWebhook = channel.url || "https://example.test/alert";
      card.appendChild(field("webhook url", urlInput("webhook-url", "webhook", placeholderWebhook)));
      var method = document.createElement("select");
      method.className = "field-input";
      method.id = "webhook-method";
      method.setAttribute("data-method", "webhook");
      ["POST", "PUT", "PATCH"].forEach(function (value) {
        var option = document.createElement("option");
        option.value = value;
        option.textContent = value;
        if (value === channel.method) option.selected = true;
        method.appendChild(option);
      });
      card.appendChild(field("method", method));

      var headerName = document.createElement("input");
      headerName.className = "field-input";
      headerName.id = "webhook-header-name";
      headerName.type = "text";
      headerName.autocomplete = "off";
      headerName.placeholder = "x-alert-secret";
      headerName.value = channel.headerName || "";
      headerName.setAttribute("data-header-name", "webhook");
      card.appendChild(field("header name, optional", headerName));

      var headerValue = document.createElement("input");
      headerValue.className = "field-input";
      headerValue.id = "webhook-header-value";
      headerValue.type = "password";
      headerValue.autocomplete = "new-password";
      headerValue.placeholder = channel.headerValueSaved ? channel.headerValue : "shared secret";
      headerValue.setAttribute("data-header-value", "webhook");
      card.appendChild(field("header value, optional", headerValue));
      card.appendChild(note(channel.urlSaved ? "saved url: " + channel.url + ". leave the url empty to keep it." : "no url saved."));

      var webhookTest = el("button", "button button-quiet");
      webhookTest.type = "button";
      webhookTest.setAttribute("data-test", "webhook");
      webhookTest.appendChild(text("test webhook"));
      card.appendChild(webhookTest);
    }

    card.appendChild(kindGrid(name, channel.kinds || []));

    var actions = el("div", "alert-actions");
    var save = el("button", "button");
    save.type = "button";
    save.appendChild(text("save " + (name === "push" ? "push" : name)));
    save.addEventListener("click", function () { saveChannel(name); });
    var result = el("span", "alert-result");
    result.setAttribute("data-result", name);
    result.setAttribute("role", "status");
    actions.appendChild(save);
    actions.appendChild(result);
    card.appendChild(actions);
    return card;
  }

  function renderChannels() {
    if (!channelList || !cfg) return;
    channelList.replaceChildren();
    channelList.appendChild(channelCard("push"));
    channelList.appendChild(channelCard("discord"));
    channelList.appendChild(channelCard("webhook"));
  }

  function checkedKinds(name) {
    var out = [];
    document.querySelectorAll('[data-kind="' + name + '"]').forEach(function (input) {
      if (input.checked) out.push(input.value);
    });
    return out;
  }

  function saveChannel(name) {
    if (busy) return;
    busy = true;
    var result = document.querySelector('[data-result="' + name + '"]');
    setResult(result, "saving...");
    var channel = {
      enabled: Boolean(document.querySelector('[data-enabled="' + name + '"]') && document.querySelector('[data-enabled="' + name + '"]').checked),
      kinds: checkedKinds(name),
    };
    var url = document.querySelector('[data-url="' + name + '"]');
    if (url && url.value.trim()) channel.url = url.value.trim();
    if (name === "webhook") {
      var method = document.querySelector('[data-method="webhook"]');
      var headerName = document.querySelector('[data-header-name="webhook"]');
      var headerValue = document.querySelector('[data-header-value="webhook"]');
      if (method) channel.method = method.value;
      if (headerName) channel.headerName = headerName.value.trim();
      if (headerValue && headerValue.value) channel.headerValue = headerValue.value;
    }
    var payload = { channels: {} };
    payload.channels[name] = channel;
    api("/api/config", payload)
      .then(function (data) {
        cfg = data.config;
        pushCount = data.pushCount === undefined ? pushCount : data.pushCount;
        renderChannels();
        var fresh = document.querySelector('[data-result="' + name + '"]');
        setResult(fresh, "saved.");
        setStatus("saved. " + pushCount + " browser subscription" + (pushCount === 1 ? "" : "s") + ".");
      })
      .catch(function (error) {
        setResult(result, error.message || "save failed.");
      })
      .finally(function () { busy = false; });
  }

  function saveThresholds(event) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    setResult(thresholdResult, "saving...");
    var values = {
      diskFreePercent: Number(document.getElementById("disk-free").value),
      memoryPercent: Number(document.getElementById("memory-high").value),
      cpuPercent: Number(document.getElementById("cpu-high").value),
      cpuSustainedSeconds: Number(document.getElementById("cpu-sustained").value),
    };
    api("/api/config", { thresholds: values })
      .then(function (data) {
        renderThresholds(data.thresholds);
        setResult(thresholdResult, "saved.");
      })
      .catch(function (error) {
        setResult(thresholdResult, error.message || "save failed.");
      })
      .finally(function () { busy = false; });
  }

  function runTest(name) {
    if (busy) return;
    busy = true;
    setResult(testResult, "sending...");
    var path = name === "all" ? "/api/test-all" : "/api/test";
    api(path, name === "all" ? {} : { channel: name })
      .then(function (data) {
        setResult(testResult, data.message || "sent.");
        return refreshHistory();
      })
      .catch(function (error) {
        setResult(testResult, error.message || "the test failed.");
      })
      .finally(function () { busy = false; });
  }

  function localTime(value) {
    var date = new Date(String(value || "").replace(" ", "T"));
    if (Number.isNaN(date.getTime())) return String(value || "");
    return date.toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }

  function renderHistory() {
    if (!historyList) return;
    historyList.replaceChildren();
    if (!history.length) {
      var empty = el("p", "alert-note");
      empty.appendChild(text("no events yet."));
      historyList.appendChild(empty);
      return;
    }
    history.forEach(function (item) {
      var row = el("article", "event-row");
      var time = el("time", "event-time");
      time.dateTime = String(item.time || "");
      time.appendChild(text(localTime(item.time)));
      var kind = el("span", "event-kind");
      var match = kinds.filter(function (entry) { return entry.key === item.kind; })[0];
      kind.appendChild(text(match ? match.label : item.kind));
      var main = el("div", "event-main");
      var service = el("span", "event-service");
      service.appendChild(text(item.service));
      var message = el("span", "event-message");
      message.appendChild(text(item.message));
      main.appendChild(service);
      main.appendChild(message);
      var channels = el("span", "event-channels");
      if (!item.channels || !item.channels.length) {
        channels.appendChild(text("none"));
      } else {
        item.channels.forEach(function (name) {
          var pill = el("span", "event-channel");
          pill.appendChild(text(name));
          channels.appendChild(pill);
        });
      }
      row.appendChild(time);
      row.appendChild(kind);
      row.appendChild(main);
      row.appendChild(channels);
      historyList.appendChild(row);
    });
  }

  function refreshHistory() {
    return fetch("/api/overview", { credentials: "same-origin" })
      .then(function (response) {
        if (response.status === 401) {
          goLogin();
          return null;
        }
        return response.json();
      })
      .then(function (data) {
        if (!data) return;
        history = data.history || [];
        pushCount = data.pushCount || 0;
        renderHistory();
        setStatus("signed in. " + pushCount + " browser subscription" + (pushCount === 1 ? "" : "s") + ".");
      })
      .catch(function () {
        setStatus("the history could not be read.");
      });
  }

  function keyBytes(value) {
    var padding = "=".repeat((4 - (value.length % 4)) % 4);
    var raw = atob((value + padding).replace(/-/g, "+").replace(/_/g, "/"));
    var output = new Uint8Array(raw.length);
    for (var index = 0; index < raw.length; index += 1) output[index] = raw.charCodeAt(index);
    return output;
  }

  function subscribePush() {
    var result = document.querySelector('#channel-list [data-result="push"]');
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      setResult(result, "this browser does not support web push.");
      return;
    }
    if (!vapidKey) {
      setResult(result, "the push key is not ready.");
      return;
    }
    setResult(result, "asking for permission...");
    Notification.requestPermission()
      .then(function (permission) {
        if (permission !== "granted") {
          setResult(result, "notifications are blocked in this browser.");
          return null;
        }
        return navigator.serviceWorker.register("/sw.js").then(function (registration) {
          return registration.pushManager.getSubscription().then(function (existing) {
            if (existing) return existing;
            return registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: keyBytes(vapidKey),
            });
          });
        });
      })
      .then(function (subscription) {
        if (!subscription) return null;
        return api("/api/subscribe", { subscription: subscription.toJSON() }).then(function (data) {
          pushCount = data.count || pushCount + 1;
          renderChannels();
          var fresh = document.querySelector('#channel-list [data-result="push"]');
          setResult(fresh, "this browser is subscribed.");
          setStatus("signed in. " + pushCount + " browser subscription" + (pushCount === 1 ? "" : "s") + ".");
        });
      })
      .catch(function (error) {
        setResult(result, error.message || "the push subscription failed.");
      });
  }

  document.addEventListener("click", function (event) {
    var button = event.target && event.target.closest ? event.target.closest("[data-test]") : null;
    if (!button) return;
    event.preventDefault();
    runTest(button.getAttribute("data-test"));
  });

  var thresholdForm = document.getElementById("threshold-form");
  if (thresholdForm) thresholdForm.addEventListener("submit", saveThresholds);

  var refresh = document.getElementById("refresh");
  if (refresh) refresh.addEventListener("click", refreshHistory);

  var logout = document.getElementById("logout");
  if (logout) {
    logout.addEventListener("click", function () {
      api("/api/logout", {}).catch(function () {}).finally(goLogin);
    });
  }

  load();
})();
