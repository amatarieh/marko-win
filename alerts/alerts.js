// The alerts page. All values arrive as text from the server; nothing here
// builds markup from a URL or a message. Keep the labels lowercase.

(function () {
  "use strict";

  var csrf = "";
  var cfg = null;
  var kinds = [];
  var history = [];
  var mutes = {};
  var maintenance = { until: 0, reason: "" };
  var historyFilter = { search: "", level: "", service: "", kind: "" };
  var pushCount = 0;
  var vapidKey = "";
  var busy = false;

  var channelList = document.getElementById("channel-list");
  var historyList = document.getElementById("history-list");
  var statusLine = document.getElementById("page-status");
  var testResult = document.getElementById("test-result");
  var thresholdResult = document.getElementById("threshold-result");
  var muteResult = document.getElementById("mute-result");
  var maintenanceResult = document.getElementById("maintenance-result");
  var muteList = document.getElementById("mute-list");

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
        mutes = data.mutes || (data.config && data.config.mutes) || {};
        maintenance = data.maintenance || (data.config && data.config.maintenance) || { until: 0, reason: "" };
        pushCount = data.pushCount || 0;
        vapidKey = data.vapidPublicKey || "";
        renderChannels();
        renderThresholds(data.thresholds);
        renderMuteControls();
        renderHistoryFilters();
        renderHistory();
        renderMaintenance();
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
      checkIntervalSeconds: "check-interval",
      slowResponseMs: "slow-response",
      latencyRiseMs: "latency-rise",
      flapCount: "flap-count",
      flapWindowSeconds: "flap-window",
      packetLossPercent: "packet-loss",
      uptimeMilestones: "uptime-milestones",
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
      label.appendChild(text(item.label + " · " + (item.level || "info")));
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
      var placeholder = channel.url || "https://discord.com/api/webhooks/your-webhook-id/your-webhook-token...";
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
      checkIntervalSeconds: Number(document.getElementById("check-interval").value),
      slowResponseMs: Number(document.getElementById("slow-response").value),
      latencyRiseMs: Number(document.getElementById("latency-rise").value),
      flapCount: Number(document.getElementById("flap-count").value),
      flapWindowSeconds: Number(document.getElementById("flap-window").value),
      packetLossPercent: Number(document.getElementById("packet-loss").value),
      uptimeMilestones: document.getElementById("uptime-milestones").value.trim(),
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

  function kindLabel(key) {
    var match = kinds.filter(function (entry) { return entry.key === key; })[0];
    return match ? match.label : key;
  }

  function fillSelect(node, values, selected, firstLabel) {
    if (!node) return;
    var keep = selected || "";
    node.replaceChildren();
    var first = document.createElement("option");
    first.value = "";
    first.textContent = firstLabel;
    node.appendChild(first);
    values.forEach(function (item) {
      var option = document.createElement("option");
      option.value = item.value;
      option.textContent = item.label;
      if (item.value === keep) option.selected = true;
      node.appendChild(option);
    });
  }

  function renderHistoryFilters() {
    var services = [];
    var seen = {};
    history.forEach(function (item) {
      if (!item.service || seen[item.service]) return;
      seen[item.service] = true;
      services.push({ value: item.service, label: item.service });
    });
    services.sort(function (a, b) { return a.label.localeCompare(b.label); });
    fillSelect(document.getElementById("history-service"), services, historyFilter.service, "all services");
    fillSelect(document.getElementById("history-kind"), kinds.map(function (item) {
      return { value: item.key, label: item.label };
    }), historyFilter.kind, "all kinds");
  }

  function historyMatches(item) {
    var level = item.level || "info";
    if (historyFilter.level && level !== historyFilter.level) return false;
    if (historyFilter.service && item.service !== historyFilter.service) return false;
    if (historyFilter.kind && item.kind !== historyFilter.kind) return false;
    if (historyFilter.search) {
      var haystack = [item.service, item.message, item.kind, kindLabel(item.kind), level].join(" ").toLowerCase();
      if (haystack.indexOf(historyFilter.search.toLowerCase()) < 0) return false;
    }
    return true;
  }

  function renderHistory() {
    if (!historyList) return;
    historyList.replaceChildren();
    var filtered = history.filter(historyMatches);
    if (!filtered.length) {
      var empty = el("p", "alert-note");
      empty.appendChild(text(history.length ? "no events match these filters." : "no events yet."));
      historyList.appendChild(empty);
      return;
    }
    filtered.forEach(function (item) {
      var row = el("article", "event-row");
      var time = el("time", "event-time");
      time.dateTime = String(item.time || "");
      time.appendChild(text(localTime(item.time)));
      var kind = el("span", "event-kind");
      kind.appendChild(text(kindLabel(item.kind)));
      var main = el("div", "event-main");
      var level = el("span", "event-level event-level-" + (item.level || "info"));
      level.appendChild(text(item.level || "info"));
      var service = el("span", "event-service");
      service.appendChild(text(item.service));
      var message = el("span", "event-message");
      message.appendChild(text(item.message));
      main.appendChild(level);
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

  function renderMuteControls() {
    var kindSelect = document.getElementById("mute-kind");
    if (kindSelect && !kindSelect.options.length) {
      kinds.forEach(function (item) {
        var option = document.createElement("option");
        option.value = item.key;
        option.textContent = item.label;
        kindSelect.appendChild(option);
      });
    }
    if (!muteList) return;
    muteList.replaceChildren();
    var active = [];
    Object.keys(mutes).sort().forEach(function (kind) {
      Object.keys(mutes[kind] || {}).forEach(function (channel) {
        var until = Number(mutes[kind][channel]) || 0;
        if (until > Date.now()) active.push({ kind: kind, channel: channel, until: until });
      });
    });
    if (!active.length) {
      muteList.appendChild(el("p", "alert-note", "no snoozes are active."));
      return;
    }
    active.forEach(function (item) {
      var row = el("div", "mute-row");
      var name = el("strong", null, kindLabel(item.kind));
      row.appendChild(name);
      row.appendChild(text(" · " + item.channel + " until " + localTime(new Date(item.until).toISOString())));
      var clear = el("button", "button button-quiet", "clear");
      clear.type = "button";
      clear.addEventListener("click", function () { clearMute(item.kind, item.channel); });
      row.appendChild(clear);
      muteList.appendChild(row);
    });
  }

  function saveMutes(next) {
    return api("/api/config", { mutes: next }).then(function (data) {
      mutes = data.mutes || {};
      renderMuteControls();
      setResult(muteResult, "saved.");
    });
  }

  function applyMute() {
    var kind = document.getElementById("mute-kind").value;
    var channel = document.getElementById("mute-channel").value;
    var minutes = Math.floor(Number(document.getElementById("mute-minutes").value));
    if (!kind || !channel || !Number.isFinite(minutes) || minutes < 1 || minutes > 10080) {
      setResult(muteResult, "choose a kind, a channel and 1 to 10080 minutes.");
      return;
    }
    var next = JSON.parse(JSON.stringify(mutes));
    if (!next[kind]) next[kind] = {};
    next[kind][channel] = Date.now() + minutes * 60000;
    saveMutes(next).catch(function (error) { setResult(muteResult, error.message || "save failed."); });
  }

  function clearMute(kind, channel) {
    var next = JSON.parse(JSON.stringify(mutes));
    if (next[kind]) {
      delete next[kind][channel];
      if (!Object.keys(next[kind]).length) delete next[kind];
    }
    saveMutes(next).catch(function (error) { setResult(muteResult, error.message || "save failed."); });
  }

  function clearKind() {
    var kind = document.getElementById("mute-kind").value;
    if (!kind) return;
    var next = JSON.parse(JSON.stringify(mutes));
    delete next[kind];
    saveMutes(next).catch(function (error) { setResult(muteResult, error.message || "save failed."); });
  }

  function renderMaintenance() {
    if (!maintenanceResult) return;
    var until = Number(maintenance && maintenance.until) || 0;
    if (until > Date.now()) {
      maintenanceResult.textContent = "maintenance until " + localTime(new Date(until).toISOString()) + ". critical events still send.";
    } else {
      maintenanceResult.textContent = "no maintenance window.";
    }
  }

  function startMaintenance() {
    var minutes = Math.floor(Number(document.getElementById("maintenance-minutes").value));
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 10080) {
      setResult(maintenanceResult, "choose 1 to 10080 minutes.");
      return;
    }
    api("/api/config", { maintenance: { until: Date.now() + minutes * 60000, reason: "manual maintenance" } })
      .then(function (data) {
        maintenance = data.maintenance || maintenance;
        renderMaintenance();
        setResult(maintenanceResult, "maintenance started.");
      })
      .catch(function (error) { setResult(maintenanceResult, error.message || "save failed."); });
  }

  function clearMaintenance() {
    api("/api/config", { maintenance: { until: 0, reason: "" } })
      .then(function (data) {
        maintenance = data.maintenance || { until: 0, reason: "" };
        renderMaintenance();
        setResult(maintenanceResult, "maintenance cleared.");
      })
      .catch(function (error) { setResult(maintenanceResult, error.message || "save failed."); });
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
        mutes = data.mutes || mutes;
        maintenance = data.maintenance || maintenance;
        pushCount = data.pushCount || 0;
        renderHistoryFilters();
        renderHistory();
        renderMuteControls();
        renderMaintenance();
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

  var search = document.getElementById("history-search");
  if (search) search.addEventListener("input", function () { historyFilter.search = search.value; renderHistory(); });
  ["history-level", "history-service", "history-kind"].forEach(function (id) {
    var node = document.getElementById(id);
    if (!node) return;
    node.addEventListener("change", function () {
      historyFilter[id.replace("history-", "")] = node.value;
      renderHistory();
    });
  });

  var muteApply = document.getElementById("mute-apply");
  if (muteApply) muteApply.addEventListener("click", applyMute);
  var muteClear = document.getElementById("mute-clear");
  if (muteClear) muteClear.addEventListener("click", clearKind);
  var maintenanceStart = document.getElementById("maintenance-start");
  if (maintenanceStart) maintenanceStart.addEventListener("click", startMaintenance);
  var maintenanceClear = document.getElementById("maintenance-clear");
  if (maintenanceClear) maintenanceClear.addEventListener("click", clearMaintenance);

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
