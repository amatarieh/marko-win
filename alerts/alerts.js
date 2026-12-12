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
  var rules = [];
  var digests = {};
  var quietHours = {};
  var services = [];
  var openAlerts = 0;
  var delivery = {};
  var queued = {};
  var recentSuppressions = [];
  var suppressed24h = 0;
  var groupSeconds = 10;
  var historyFilter = { search: "", level: "", service: "", kind: "", channel: "", status: "", since: "" };
  var pushCount = 0;
  var vapidKey = "";
  var editingRule = "";
  var busy = false;

  var channelList = document.getElementById("channel-list");
  var historyList = document.getElementById("history-list");
  var statusLine = document.getElementById("page-status");
  var testResult = document.getElementById("test-result");
  var thresholdResult = document.getElementById("threshold-result");
  var muteResult = document.getElementById("mute-result");
  var maintenanceResult = document.getElementById("maintenance-result");
  var muteList = document.getElementById("mute-list");
  var ruleList = document.getElementById("rule-list");
  var ruleResult = document.getElementById("rule-result");
  var overviewStates = document.getElementById("overview-states");
  var overviewStats = document.getElementById("overview-stats");
  var overviewSuppressed = document.getElementById("overview-suppressed");
  var overviewStamp = document.getElementById("overview-stamp");

  function text(value) {
    return document.createTextNode(value === null || value === undefined ? "" : String(value));
  }

  function el(tag, className, content) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined && content !== null) node.appendChild(text(content));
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
    return fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "x-csrf": csrf },
      body: JSON.stringify(body || {}),
    }).then(function (response) {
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
        apply(data);
        setStatus("signed in. " + pushCount + " browser subscription" + (pushCount === 1 ? "" : "s") + ".");
      })
      .catch(function (error) {
        setStatus(error.message || "the settings could not be read.");
      });
  }

  function apply(data) {
    csrf = data.csrf;
    cfg = data.config;
    kinds = data.eventKinds || [];
    history = data.history || [];
    mutes = data.mutes || (data.config && data.config.mutes) || {};
    maintenance = data.maintenance || (data.config && data.config.maintenance) || { until: 0, reason: "" };
    rules = data.rules || [];
    services = data.services || [];
    openAlerts = Number(data.openAlerts) || 0;
    delivery = data.delivery || {};
    queued = data.queued || {};
    recentSuppressions = data.recentSuppressions || [];
    suppressed24h = Number(data.suppressed24h) || 0;
    groupSeconds = data.groupSeconds === undefined ? 10 : Number(data.groupSeconds);
    digests = {};
    (data.digests || []).forEach(function (item) { digests[item.channel] = item; });
    quietHours = data.quietHours || {};
    pushCount = data.pushCount || 0;
    vapidKey = data.vapidPublicKey || "";
    renderOverview();
    renderChannels();
    renderRules();
    renderThresholds(data.thresholds);
    renderMuteControls();
    renderHistoryFilters();
    renderHistory();
    renderMaintenance();
  }

  /* ---------- overview ---------- */

  function stat(label, value, hint) {
    var group = el("div", "stat");
    var term = el("dt", "stat-label", label);
    var number = el("dd", "stat-value", value);
    group.appendChild(term);
    group.appendChild(number);
    if (hint) group.appendChild(el("dd", "stat-hint", hint));
    return group;
  }

  function renderOverview() {
    if (overviewStamp) {
      overviewStamp.textContent = openAlerts
        ? openAlerts + " service" + (openAlerts === 1 ? " is" : "s are") + " not up."
        : "every service is up.";
    }
    if (overviewStates) {
      overviewStates.replaceChildren();
      if (!services.length) {
        overviewStates.appendChild(el("p", "alert-note", "no service states are known yet."));
      } else {
        services.forEach(function (service) {
          var row = el("div", "state-row");
          row.appendChild(el("span", "state-name", service.name));
          row.appendChild(el("span", "state-pill state-pill-" + service.state, service.state));
          overviewStates.appendChild(row);
        });
      }
    }
    if (overviewStats) {
      overviewStats.replaceChildren();
      overviewStats.appendChild(stat("open alerts", String(openAlerts), openAlerts ? "not up" : "none"));
      overviewStats.appendChild(stat("suppressed, 24 h", String(suppressed24h), "ignored for frequency"));
      overviewStats.appendChild(stat("push delivered", String(Number(delivery.push) || 0), "since restart"));
      overviewStats.appendChild(stat("discord delivered", String(Number(delivery.discord) || 0), "since restart"));
      overviewStats.appendChild(stat("webhook delivered", String(Number(delivery.webhook) || 0), "since restart"));
      overviewStats.appendChild(stat(
        "queued now",
        String((Number(queued.push) || 0) + (Number(queued.discord) || 0) + (Number(queued.webhook) || 0)),
        "group, digest or quiet hours",
      ));
    }
    if (!overviewSuppressed) return;
    overviewSuppressed.replaceChildren();
    if (!recentSuppressions.length) {
      overviewSuppressed.appendChild(el("p", "alert-note", "no alert has been suppressed yet."));
      return;
    }
    overviewSuppressed.appendChild(el("p", "alert-subhead", "recent suppressions"));
    recentSuppressions.forEach(function (item) {
      var row = el("div", "suppress-row");
      row.appendChild(el("time", "suppress-time", localTime(item.time)));
      row.appendChild(el("span", "suppress-rule", item.rule || "rule"));
      row.appendChild(el("span", "suppress-text", kindLabel(item.kind) + " · " + item.service + " · " + item.channel));
      row.appendChild(el("span", "suppress-count", item.folded ? item.folded + " folded" : item.count + " in window"));
      overviewSuppressed.appendChild(row);
    });
  }

  /* ---------- rules ---------- */

  function kindOptions(select, anyLabel) {
    if (!select) return;
    select.replaceChildren();
    if (anyLabel) {
      var any = document.createElement("option");
      any.value = "*";
      any.textContent = anyLabel;
      select.appendChild(any);
    }
    kinds.forEach(function (item) {
      var option = document.createElement("option");
      option.value = item.key;
      option.textContent = item.label + " · " + item.level;
      select.appendChild(option);
    });
  }

  function renderRules() {
    if (!ruleList) return;
    ruleList.replaceChildren();
    if (!rules.length) {
      ruleList.appendChild(el("p", "alert-note", "no rules. a burst is sent one message at a time until you add one."));
    }
    rules.forEach(function (rule) {
      var row = el("article", "rule-row");
      row.setAttribute("data-rule", rule.id);
      var head = el("div", "rule-head");
      head.appendChild(el("h3", "rule-name", rule.label || "rule"));
      var stats = (rule.suppressed || 0) + " suppressed";
      if (rule.summaries) stats += " · " + rule.summaries + " summar" + (rule.summaries === 1 ? "y" : "ies");
      head.appendChild(el("span", "rule-stat", stats));
      row.appendChild(head);
      var meta = el("p", "rule-text", rule.text || "");
      row.appendChild(meta);
      var tags = el("div", "rule-tags");
      if (!rule.enabled) tags.appendChild(el("span", "event-level event-level-info", "off"));
      if (rule.critical) tags.appendChild(el("span", "event-level event-level-warn", "critical muted"));
      if (rule.summary) tags.appendChild(el("span", "rule-note", "one summary at the end"));
      else tags.appendChild(el("span", "rule-note", "no summary"));
      if (rule.lastSuppressedAt) tags.appendChild(el("span", "rule-note", "last " + localTime(new Date(rule.lastSuppressedAt).toISOString())));
      var edit = el("button", "button button-quiet", "edit");
      edit.type = "button";
      edit.addEventListener("click", function () { fillRule(rule); });
      tags.appendChild(edit);
      row.appendChild(tags);
      ruleList.appendChild(row);
    });
  }

  function fillRule(rule) {
    editingRule = rule ? rule.id : "";
    kindOptions(document.getElementById("rule-kind"), "any kind");
    if (rule) {
      document.getElementById("rule-kind").value = rule.kind;
      document.getElementById("rule-channel").value = rule.channel;
      document.getElementById("rule-service").value = rule.service || "";
      document.getElementById("rule-max").value = rule.maxCount;
      document.getElementById("rule-window").value = rule.windowMinutes;
      document.getElementById("rule-cooldown").value = rule.cooldownMinutes;
      document.getElementById("rule-label").value = rule.label || "";
      document.getElementById("rule-per-service").checked = Boolean(rule.perService);
      document.getElementById("rule-summary").checked = Boolean(rule.summary);
      document.getElementById("rule-critical").checked = Boolean(rule.critical);
      document.getElementById("rule-enabled").checked = Boolean(rule.enabled);
      setResult(ruleResult, "editing " + (rule.label || rule.id) + ".");
    } else {
      document.getElementById("rule-kind").value = "*";
      document.getElementById("rule-channel").value = "*";
      document.getElementById("rule-service").value = "";
      document.getElementById("rule-max").value = 5;
      document.getElementById("rule-window").value = 10;
      document.getElementById("rule-cooldown").value = 0;
      document.getElementById("rule-label").value = "";
      document.getElementById("rule-per-service").checked = true;
      document.getElementById("rule-summary").checked = true;
      document.getElementById("rule-critical").checked = false;
      document.getElementById("rule-enabled").checked = true;
      setResult(ruleResult, "a new rule.");
    }
    var form = document.getElementById("rule-form");
    if (form && form.scrollIntoView) form.scrollIntoView({ block: "nearest" });
  }

  function ruleFromForm() {
    var kind = document.getElementById("rule-kind").value || "*";
    var channel = document.getElementById("rule-channel").value || "*";
    var label = document.getElementById("rule-label").value.trim();
    return {
      id: editingRule || undefined,
      kind: kind,
      channel: channel,
      service: document.getElementById("rule-service").value.trim(),
      maxCount: Number(document.getElementById("rule-max").value),
      windowMinutes: Number(document.getElementById("rule-window").value),
      cooldownMinutes: Number(document.getElementById("rule-cooldown").value),
      label: label,
      perService: document.getElementById("rule-per-service").checked,
      summary: document.getElementById("rule-summary").checked,
      critical: document.getElementById("rule-critical").checked,
      enabled: document.getElementById("rule-enabled").checked,
    };
  }

  function saveRule(event) {
    if (event) event.preventDefault();
    if (busy) return;
    var payload = ruleFromForm();
    if (payload.maxCount < 1 || payload.windowMinutes < 1) {
      setResult(ruleResult, "the count and the window must be at least 1.");
      return;
    }
    if (payload.critical && !window.confirm("This rule will also mute critical events. Continue?")) return;
    busy = true;
    setResult(ruleResult, "saving...");
    api("/api/rules", { rule: payload })
      .then(function (data) {
        rules = data.rules || rules;
        editingRule = data.rule && data.rule.id ? data.rule.id : editingRule;
        renderRules();
        setResult(ruleResult, "saved. " + (data.rule && data.rule.text ? data.rule.text : ""));
      })
      .catch(function (error) {
        setResult(ruleResult, error.message || "the rule was not saved.");
      })
      .finally(function () { busy = false; });
  }

  function deleteRule() {
    if (!editingRule) {
      setResult(ruleResult, "choose a rule to delete first.");
      return;
    }
    if (!window.confirm("Delete this rule? Its history rows stay.")) return;
    busy = true;
    setResult(ruleResult, "deleting...");
    api("/api/rules/delete", { id: editingRule })
      .then(function (data) {
        rules = data.rules || [];
        editingRule = "";
        renderRules();
        fillRule(null);
        setResult(ruleResult, "the rule was deleted.");
      })
      .catch(function (error) {
        setResult(ruleResult, error.message || "the rule was not deleted.");
      })
      .finally(function () { busy = false; });
  }

  /* ---------- channels ---------- */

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

  function makeSwitch(name, checked, labelText, attribute) {
    var label = el("label", "switch");
    var input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(checked);
    input.setAttribute(attribute || "data-enabled", name);
    label.appendChild(input);
    label.appendChild(text(labelText || "enabled"));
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

  function quietFor(name) {
    return quietHours[name] || { enabled: false, start: "22:00", end: "07:00" };
  }

  function digestFor(name) {
    return digests[name] || { enabled: false, minutes: 60 };
  }

  function channelTiming(channel, name) {
    var block = el("div", "channel-timing");
    var quiet = quietFor(name);
    var digest = digestFor(name);

    var quietRow = el("div", "channel-option");
    quietRow.appendChild(makeSwitch(name, quiet.enabled, "quiet hours", "data-quiet-enabled"));
    var from = document.createElement("input");
    from.className = "field-input time-input";
    from.type = "time";
    from.value = quiet.start;
    from.setAttribute("data-quiet-start", name);
    from.setAttribute("aria-label", name + " quiet hours start");
    var to = document.createElement("input");
    to.className = "field-input time-input";
    to.type = "time";
    to.value = quiet.end;
    to.setAttribute("data-quiet-end", name);
    to.setAttribute("aria-label", name + " quiet hours end");
    quietRow.appendChild(from);
    quietRow.appendChild(el("span", "channel-dash", "to"));
    quietRow.appendChild(to);
    block.appendChild(quietRow);
    block.appendChild(note("during quiet hours a non critical alert waits and goes out as one message at the end. critical events still send."));

    var digestRow = el("div", "channel-option");
    digestRow.appendChild(makeSwitch(name, digest.enabled, "digest", "data-digest-enabled"));
    var minutes = document.createElement("input");
    minutes.className = "field-input number-input";
    minutes.type = "number";
    minutes.min = "5";
    minutes.max = "1440";
    minutes.step = "5";
    minutes.value = digest.minutes;
    minutes.setAttribute("data-digest-minutes", name);
    minutes.setAttribute("aria-label", name + " digest minutes");
    digestRow.appendChild(minutes);
    digestRow.appendChild(el("span", "channel-dash", "minutes"));
    block.appendChild(digestRow);
    block.appendChild(note("a digest sends one message for each window instead of one message for each event. critical events are not held."));
    return block;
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

    card.appendChild(channelTiming(name === "push" ? "push" : name, name));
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
    var enabledNode = document.querySelector('[data-enabled="' + name + '"]');
    var channel = {
      enabled: Boolean(enabledNode && enabledNode.checked),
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
    var quietSwitch = document.querySelector('[data-quiet-enabled="' + name + '"]');
    var digestSwitch = document.querySelector('[data-digest-enabled="' + name + '"]');
    var quietStart = document.querySelector('[data-quiet-start="' + name + '"]');
    var quietEnd = document.querySelector('[data-quiet-end="' + name + '"]');
    var digestMinutes = document.querySelector('[data-digest-minutes="' + name + '"]');
    var payload = { channels: {}, digests: {}, quietHours: {} };
    payload.channels[name] = channel;
    payload.digests[name] = {
      enabled: Boolean(digestSwitch && digestSwitch.checked),
      minutes: Number(digestMinutes && digestMinutes.value),
    };
    payload.quietHours[name] = {
      enabled: Boolean(quietSwitch && quietSwitch.checked),
      start: quietStart ? quietStart.value : "22:00",
      end: quietEnd ? quietEnd.value : "07:00",
    };
    api("/api/config", payload)
      .then(function () {
        return load();
      })
      .then(function () {
        var fresh = document.querySelector('[data-result="' + name + '"]');
        setResult(fresh, "saved.");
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
    var names = [];
    var seen = {};
    history.forEach(function (item) {
      if (!item.service || seen[item.service]) return;
      seen[item.service] = true;
      names.push({ value: item.service, label: item.service });
    });
    names.sort(function (a, b) { return a.label.localeCompare(b.label); });
    fillSelect(document.getElementById("history-service"), names, historyFilter.service, "all services");
    fillSelect(document.getElementById("history-kind"), kinds.map(function (item) {
      return { value: item.key, label: item.label };
    }), historyFilter.kind, "all kinds");
  }

  function historyMatches(item) {
    var level = item.level || "info";
    var status = item.status || "sent";
    if (historyFilter.level && level !== historyFilter.level) return false;
    if (historyFilter.service && item.service !== historyFilter.service) return false;
    if (historyFilter.kind && item.kind !== historyFilter.kind) return false;
    if (historyFilter.status && status !== historyFilter.status) return false;
    if (historyFilter.channel) {
      var channels = item.channels || [];
      var suppressed = (item.suppressed || []).map(function (entry) { return entry.channel; });
      if (channels.indexOf(historyFilter.channel) < 0 && suppressed.indexOf(historyFilter.channel) < 0) return false;
    }
    if (historyFilter.since) {
      var then = new Date(String(item.time || "").replace(" ", "T")).getTime();
      var span = { "15m": 900000, "1h": 3600000, "6h": 21600000, "24h": 86400000, "7d": 604800000 }[historyFilter.since] || 0;
      if (span && (!Number.isFinite(then) || Date.now() - then > span)) return false;
    }
    if (historyFilter.search) {
      var haystack = [item.service, item.message, item.kind, kindLabel(item.kind), level, status].join(" ");
      (item.channels || []).forEach(function (name) { haystack += " " + name; });
      (item.suppressed || []).forEach(function (entry) { haystack += " " + (entry.rule || "") + " " + (entry.reason || ""); });
      if (haystack.toLowerCase().indexOf(historyFilter.search.toLowerCase()) < 0) return false;
    }
    return true;
  }

  function findRule(id) {
    return rules.filter(function (rule) { return rule.id === id; })[0];
  }

  function renderHistory() {
    if (!historyList) return;
    historyList.replaceChildren();
    var filtered = history.filter(historyMatches);
    if (!filtered.length) {
      historyList.appendChild(el("p", "alert-note", history.length ? "no events match these filters." : "no events yet."));
      return;
    }
    filtered.forEach(function (item) {
      var status = item.status || "sent";
      var row = el("article", "event-row");
      row.setAttribute("data-status", status);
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
      if (status !== "sent") main.appendChild(el("span", "event-status", status));

      (item.suppressed || []).forEach(function (entry) {
        var fold = el("p", "event-fold");
        var words = (entry.folded > 1 ? entry.folded + " folded · " : "") +
          (entry.criticalMuted ? "critical muted on purpose · " : "") +
          "rule: " + (entry.rule || entry.ruleId || "rule");
        if (entry.firstAt) words += " · first " + localTime(new Date(entry.firstAt).toISOString());
        if (entry.lastAt) words += " · last " + localTime(new Date(entry.lastAt).toISOString());
        if (entry.count) words += " · " + entry.count + " in window";
        fold.appendChild(text(words));
        if (entry.ruleId) {
          var edit = el("button", "rule-link", "edit rule");
          edit.type = "button";
          edit.setAttribute("data-edit-rule", entry.ruleId);
          fold.appendChild(edit);
        }
        main.appendChild(fold);
      });

      (item.queued || []).forEach(function (entry) {
        var fold = el("p", "event-fold");
        fold.appendChild(text("queued for " + entry.channel + " · " + entry.reason + (entry.at ? " · " + localTime(entry.at) : "")));
        main.appendChild(fold);
      });

      var channels = el("span", "event-channels");
      if (!item.channels || !item.channels.length) {
        var suppressedChannels = (item.suppressed || []).map(function (entry) { return entry.channel; });
        channels.appendChild(text(suppressedChannels.length ? "ignored " + suppressedChannels.join(", ") : "none"));
      } else {
        item.channels.forEach(function (name) {
          channels.appendChild(el("span", "event-channel", name));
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
      row.appendChild(el("strong", null, kindLabel(item.kind)));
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
        apply(data);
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
    var target = event.target && event.target.closest ? event.target : null;
    if (!target) return;
    var test = target.closest("[data-test]");
    if (test) {
      event.preventDefault();
      runTest(test.getAttribute("data-test"));
      return;
    }
    var edit = target.closest("[data-edit-rule]");
    if (edit) {
      event.preventDefault();
      var rule = findRule(edit.getAttribute("data-edit-rule"));
      if (rule) {
        fillRule(rule);
        setResult(ruleResult, "editing " + (rule.label || rule.id) + ".");
      } else {
        setResult(ruleResult, "that rule was removed. the history row stays.");
      }
    }
  });

  var thresholdForm = document.getElementById("threshold-form");
  if (thresholdForm) thresholdForm.addEventListener("submit", saveThresholds);

  var ruleForm = document.getElementById("rule-form");
  if (ruleForm) ruleForm.addEventListener("submit", saveRule);
  var ruleReset = document.getElementById("rule-reset");
  if (ruleReset) ruleReset.addEventListener("click", function () { fillRule(null); });
  var ruleDelete = document.getElementById("rule-delete");
  if (ruleDelete) ruleDelete.addEventListener("click", deleteRule);

  var search = document.getElementById("history-search");
  if (search) search.addEventListener("input", function () { historyFilter.search = search.value; renderHistory(); });
  ["history-level", "history-service", "history-kind", "history-channel", "history-status", "history-window"].forEach(function (id) {
    var node = document.getElementById(id);
    if (!node) return;
    node.addEventListener("change", function () {
      var key = id.replace("history-", "");
      historyFilter[key === "window" ? "since" : key] = node.value;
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

  kindOptions(document.getElementById("rule-kind"), "any kind");
  load();
})();
