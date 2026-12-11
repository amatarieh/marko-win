// Sign in without a native form navigation. The response is the panel on
// success, or the same login page with one plain error sentence on failure.

(function () {
  "use strict";

  var form = document.getElementById("login-form");
  var password = document.getElementById("password");
  var error = document.getElementById("login-error");
  if (!form || !password || !error) return;

  function showError(message) {
    error.textContent = message;
    error.hidden = false;
    password.value = "";
    password.focus();
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (!password.value) {
      showError("enter the password.");
      return;
    }
    error.hidden = true;

    fetch("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: password.value }),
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
          showError((notice && notice.textContent.trim()) || "the password is not correct.");
        });
      })
      .catch(function () {
        showError("the request failed. try again.");
      });
  });
})();
