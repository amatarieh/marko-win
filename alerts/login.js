// Sign in without a native form navigation. The response is the panel on
// success, or the same login page with one plain error sentence on failure.

(function () {
  "use strict";

  var form = document.getElementById("login-form");
  var pin = document.getElementById("pin");
  var error = document.getElementById("login-error");
  if (!form || !pin || !error) return;

  function showError(message) {
    error.textContent = message;
    error.hidden = false;
    pin.value = "";
    pin.focus();
  }

  pin.addEventListener("input", function () {
    var digits = pin.value.replace(/\D/g, "").slice(0, 6);
    if (pin.value !== digits) pin.value = digits;
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (!/^\d{6}$/.test(pin.value)) {
      showError("enter the six digit pin.");
      return;
    }
    error.hidden = true;

    fetch("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ pin: pin.value }),
      credentials: "same-origin",
    })
      .then(function (response) {
        if (response.redirected || response.ok) {
          window.location.assign("/");
          return null;
        }
        return response.text().then(function (html) {
          var page = new DOMParser().parseFromString(html, "text/html");
          var notice = page.querySelector(".notice");
          showError((notice && notice.textContent.trim()) || "the pin is not correct.");
        });
      })
      .catch(function () {
        showError("the request failed. try again.");
      });
  });
})();
