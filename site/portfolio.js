// Repositories page script for port 8080. No framework, no build step.
// It reads /api/repos, which this server fills from api.marko.win.

(function () {
  "use strict";

  var root = document.getElementById("repos");
  var stamp = document.querySelector("[data-stamp]");
  var countNode = document.querySelector("[data-count]");
  var cacheNode = document.querySelector("[data-cache]");
  if (!root) return;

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

  function plural(count, one, many) {
    return count + " " + (count === 1 ? one : many);
  }

  function withTip(node, text) {
    return window.OverlayTips.tip(node, text);
  }

  function formatDate(value, withYear) {
    var date = new Date(value);
    if (!value || isNaN(date.getTime())) return "–";
    var options = { day: "numeric", month: "short" };
    if (withYear) options.year = "numeric";
    return new Intl.DateTimeFormat("en-GB", options).format(date).toLowerCase();
  }

  function formatStamp(value) {
    var date = new Date(value);
    if (!value || isNaN(date.getTime())) return null;
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
    }).format(date).toLowerCase();
  }

  function repoLink(url, text) {
    var link = el("a", "detail-link", text);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function field(label, value, tip) {
    var dt = withTip(el("dt", null, label), tip);
    var dd = el("dd");
    if (typeof value === "string") dd.textContent = value;
    else dd.appendChild(value);
    return [dt, dd];
  }

  function renderDetail(panel, repo) {
    clear(panel);
    var list = el("dl", "detail-list");

    var description = repo.description || "–";
    field("description", description, "the full github description").forEach(function (node) {
      list.appendChild(node);
    });
    field("primary language", repo.language || "–", "the main language github lists").forEach(function (node) {
      list.appendChild(node);
    });
    field("stars", plural(repo.stars, "star", "stars"), "the number of stargazers").forEach(function (node) {
      list.appendChild(node);
    });
    field("last push", formatDate(repo.updatedAt, true), "the last push date github lists").forEach(function (node) {
      list.appendChild(node);
    });
    field("repository", repoLink(repo.url, "open repository"), "the public github repository").forEach(function (node) {
      list.appendChild(node);
    });

    if (repo.homepage && /^https?:\/\//i.test(repo.homepage)) {
      field("live page", repoLink(repo.homepage, "open live page"), "the live page listed on github").forEach(function (node) {
        list.appendChild(node);
      });
    }

    panel.appendChild(list);
    window.OverlayTips.bind(panel);
  }

  function closeRow(item) {
    var button = item.querySelector(".row-main");
    var panel = item.querySelector(".detail");
    item.classList.remove("is-open");
    if (button) button.setAttribute("aria-expanded", "false");
    if (panel) panel.hidden = true;
    window.OverlayTips.hide();
  }

  function toggleRow(item, repo, panel) {
    if (openRow === item) {
      closeRow(item);
      openRow = null;
      return;
    }
    if (openRow) closeRow(openRow);
    openRow = item;
    item.classList.add("is-open");
    var button = item.querySelector(".row-main");
    if (button) button.setAttribute("aria-expanded", "true");
    if (panel) {
      panel.hidden = false;
      renderDetail(panel, repo);
    }
  }

  function repoRow(repo, index) {
    var item = el("li", "row");
    var main = el("div", "row-main");
    main.setAttribute("role", "button");
    main.tabIndex = 0;
    main.setAttribute("aria-expanded", "false");
    var id = "repo-detail-" + index;
    main.setAttribute("aria-controls", id);

    var name = repo.name || "unnamed repository";
    main.appendChild(withTip(el("span", "row-name", name), "open or close the details for " + name));

    var pills = el("span", "repo-pills");
    if (repo.owner) {
      pills.appendChild(withTip(el("span", "repo-pill", repo.owner), "the github account that owns this repository"));
    }
    if (repo.language) {
      pills.appendChild(withTip(el("span", "repo-pill", repo.language), "the main language github lists"));
    } else {
      pills.appendChild(withTip(el("span", "repo-pill", "no language"), "github lists no main language"));
    }
    pills.appendChild(withTip(el("span", "repo-pill", plural(repo.stars, "star", "stars")), "the number of stargazers"));
    var date = el("span", "repo-pill", formatDate(repo.updatedAt, true));
    pills.appendChild(withTip(date, "the last push date github lists"));
    if (repo.archived) pills.appendChild(withTip(el("span", "repo-pill", "archived"), "github marks this repository as archived"));
    main.appendChild(pills);

    var panel = el("div", "detail");
    panel.id = id;
    panel.hidden = true;

    main.addEventListener("click", function () {
      toggleRow(item, repo, panel);
    });
    main.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggleRow(item, repo, panel);
    });

    item.appendChild(main);
    item.appendChild(panel);
    return item;
  }

  function renderError(message, hint, onRetry) {
    clear(root);
    root.setAttribute("aria-busy", "false");
    if (countNode) countNode.textContent = "– repositories";

    var box = el("p", "notice notice-error");
    box.appendChild(el("strong", "notice-title", lower(message || "the repository list could not be loaded.")));
    box.appendChild(el("span", "notice-hint", lower(hint || "try again in a moment.")));

    var retry = el("button", "retry", "try again");
    retry.type = "button";
    retry.addEventListener("click", onRetry);
    box.appendChild(retry);
    root.appendChild(box);

    if (stamp) stamp.textContent = "the repository api did not answer.";
  }

  function renderEmpty() {
    clear(root);
    root.setAttribute("aria-busy", "false");
    if (countNode) countNode.textContent = "0 repositories";
    if (cacheNode) cacheNode.textContent = "no cache yet";

    var box = el("div", "empty");
    box.appendChild(el("p", "empty-title", "no public repositories yet."));
    box.appendChild(el("p", "empty-text",
      "both accounts have nothing public on github right now. the list fills itself when a repository is made public."));
    root.appendChild(box);

    if (stamp) stamp.textContent = "nothing to show.";
  }

  function render(data) {
    clear(root);
    root.setAttribute("aria-busy", "false");
    window.OverlayTips.hide();
    openRow = null;

    var repos = Array.isArray(data.repos) ? data.repos : [];
    var accounts = Array.isArray(data.accounts) ? data.accounts : [];
    var meta = data.meta || {};

    if (!repos.length) {
      if (data.error) renderError(data.error.message, data.error.hint, load);
      else renderEmpty();
      return;
    }

    if (countNode) countNode.textContent = plural(repos.length, "repository", "repositories");

    var when = formatStamp(meta.fetchedAt);
    var note = when ? (meta.cached ? "cache from " : "read ") + when : "no cache time";
    if (meta.stale) note = "old " + note + ". the api is not answering";
    if (cacheNode) cacheNode.textContent = note;

    if (meta.stale) {
      var notice = el("p", "notice");
      notice.appendChild(el("strong", "notice-title", "showing the last good copy."));
      notice.appendChild(el("span", "notice-hint", "api.marko.win is not answering, so this list comes from the cache."));
      root.appendChild(notice);
    }

    var groups = [];
    accounts.forEach(function (account) {
      groups.push({ login: account.login, repos: [] });
    });
    repos.forEach(function (repo) {
      var group = groups.find(function (item) {
        return item.login === repo.owner;
      });
      if (!group) {
        group = { login: repo.owner || "unknown", repos: [] };
        groups.push(group);
      }
      group.repos.push(repo);
    });

    groups.forEach(function (group) {
      if (!group.repos.length) return;
      var section = el("section", "account");
      var head = el("h2", "account-head");
      head.appendChild(el("span", "account-name", group.login));
      head.appendChild(
        withTip(
          el("span", "account-count", String(group.repos.length)),
          "repositories in this account",
        ),
      );
      section.appendChild(head);

      var list = el("ul", "rows");
      group.repos.forEach(function (repo, index) {
        list.appendChild(repoRow(repo, group.login + "-" + index));
      });
      section.appendChild(list);
      root.appendChild(section);
    });

    window.OverlayTips.bind(root);

    if (stamp) {
      var time = formatStamp(meta.fetchedAt);
      stamp.textContent = time ? "cached " + time + "." : "cache time unknown.";
    }
  }

  function load() {
    root.setAttribute("aria-busy", "true");

    fetch("/api/repos", { headers: { Accept: "application/json" }, cache: "no-store" })
      .then(function (response) {
        return response.json().then(function (data) {
          return { status: response.status, data: data };
        });
      })
      .then(function (result) {
        render(result.data || {});
      })
      .catch(function () {
        renderError("the page could not reach its own server.", "check the connection to this machine, then try again.", load);
      });
  }

  window.OverlayTips.bind(document);
  load();
})();
