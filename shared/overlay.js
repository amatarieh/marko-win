// Shared overlay for image alt text and short descriptions. Every site uses
// this file, so the panel, the arrow and the keyboard behaviour cannot drift.
// The panel opens below the element and flips above only when there is no room.

(function () {
  "use strict";

  var tipNode = null;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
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

  function hide() {
    if (tipNode) tipNode.classList.remove("is-on");
  }

  function show(node) {
    var text = String(node.getAttribute("data-tip") || "").trim();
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

  function tip(node, text) {
    node.setAttribute("data-tip", String(text === undefined || text === null ? "" : text));
    return node;
  }

  function bind(scope) {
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
        show(node);
      });
      node.addEventListener("mouseleave", hide);
      node.addEventListener("focus", function () {
        show(node);
      });
      node.addEventListener("blur", hide);
    });
  }

  window.OverlayTips = { tip: tip, bind: bind, hide: hide };
})();
