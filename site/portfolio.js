// Repositories page script for port 8080. No framework, no build step.
// It reads /api/repos, which this server fills from api.marko.win.

(function () {
  "use strict";

  var root = document.getElementById("repos");
  var stamp = document.querySelector("[data-stamp]");
  if (!root) return;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatDate(value) {
    var date = new Date(value);
    if (!value || isNaN(date.getTime())) return "Unknown date";
    return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(date);
  }

  function formatStamp(value) {
    var date = new Date(value);
    if (!value || isNaN(date.getTime())) return null;
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit",
    }).format(date);
  }

  function plural(count, one, many) {
    return count + " " + (count === 1 ? one : many);
  }

  function fact() {
    return el("span", "fact");
  }

  function repoRow(repo) {
    var item = el("li", "row");
    var head = el("div", "row-head");

    var id = el("div", "row-id");
    var name = el("a", "row-name", repo.name || "Unnamed repository");
    name.href = repo.url;
    name.target = "_blank";
    name.rel = "noopener noreferrer";
    id.appendChild(name);
    // The account name exactly as GitHub writes it.
    if (repo.owner) id.appendChild(el("span", "owner", repo.owner));
    head.appendChild(id);

    var facts = el("div", "facts");

    if (repo.language) {
      var lang = fact();
      lang.appendChild(el("span", "lang-dot"));
      lang.appendChild(document.createTextNode(repo.language));
      facts.appendChild(lang);
    }

    facts.appendChild(fact()).textContent = plural(repo.stars, "star", "stars");

    var when = fact();
    when.appendChild(document.createTextNode("Updated "));
    var time = el("time", null, formatDate(repo.updatedAt));
    if (repo.updatedAt) time.dateTime = repo.updatedAt;
    when.appendChild(time);
    facts.appendChild(when);

    if (repo.archived) facts.appendChild(el("span", "owner", "Archived"));

    head.appendChild(facts);
    item.appendChild(head);

    if (repo.description) item.appendChild(el("p", "row-desc", repo.description));

    return item;
  }

  function renderError(message, hint, onRetry) {
    clear(root);
    root.setAttribute("aria-busy", "false");

    var box = el("p", "notice notice-error");
    box.appendChild(el("strong", "notice-title", message || "The repository list could not be loaded."));
    box.appendChild(el("span", "notice-hint", hint || "Try again in a moment."));

    var retry = el("button", "retry", "Try again");
    retry.type = "button";
    retry.addEventListener("click", onRetry);
    box.appendChild(retry);
    root.appendChild(box);

    if (stamp) stamp.textContent = "The repository API did not answer.";
  }

  function renderEmpty() {
    clear(root);
    root.setAttribute("aria-busy", "false");

    var box = el("div", "empty");
    box.appendChild(el("p", "empty-title", "No public repositories yet."));
    box.appendChild(el("p", "empty-text",
      "Both accounts have nothing public on GitHub right now. The list fills itself when a repository is made public."));
    root.appendChild(box);

    if (stamp) stamp.textContent = "Nothing to show.";
  }

  function render(data) {
    clear(root);
    root.setAttribute("aria-busy", "false");

    var repos = Array.isArray(data.repos) ? data.repos : [];
    var meta = data.meta || {};

    if (meta.stale) {
      var cached = el("p", "notice");
      cached.appendChild(el("strong", "notice-title", "Showing the last good copy."));
      cached.appendChild(el("span", "notice-hint",
        "api.marko.win is not answering right now, so this list comes from the cache."));
      root.appendChild(cached);
    }

    if (!repos.length) {
      var failure = data.error;
      if (failure) {
        renderError(failure.message, failure.hint, load);
      } else {
        renderEmpty();
      }
      return;
    }

    var list = el("ul", "rows");
    repos.forEach(function (repo) {
      list.appendChild(repoRow(repo));
    });
    root.appendChild(list);

    if (stamp) {
      var when = formatStamp(meta.fetchedAt);
      var parts = [plural(repos.length, "repository", "repositories") + "."];
      if (when) {
        parts.push((meta.cached ? "Cached copy from " : "Read from GitHub at ") + when + ".");
      }
      parts.push(meta.stale ? "The API is not answering." : "From api.marko.win.");
      stamp.textContent = parts.join(" ");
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
        renderError(
          "The page could not reach its own server.",
          "Check the connection to this machine, then try again.",
          load,
        );
      });
  }

  load();
})();
