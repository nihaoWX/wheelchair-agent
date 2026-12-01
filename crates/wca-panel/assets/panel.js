// Show a readable message when an htmx action cannot reach or authenticate to
// the panel, instead of leaving the page looking inert.
(function () {
	"use strict";

	function showNote(text) {
		var note = document.getElementById("wca-connection-note");
		if (!note) {
			note = document.createElement("div");
			note.id = "wca-connection-note";
			note.className = "wca-connection-note";
			note.setAttribute("role", "alert");
			document.body.appendChild(note);
		}
		note.textContent = text;
	}

	document.addEventListener("htmx:responseError", function (event) {
		if (event.detail && event.detail.xhr && event.detail.xhr.status === 401) {
			showNote(
				document.body.dataset.sessionExpired ||
					"Session expired. Reopen the URL printed by wheelchair-agent-panel --print-url.",
			);
		}
	});

	document.addEventListener("htmx:sendError", function () {
		showNote(
			document.body.dataset.panelUnreachable ||
				"Cannot reach the panel. Is the panel process still running?",
		);
	});

	// The three dropdowns and the custom-range dates submit the GET form as soon
	// as they change, so the URL always describes what is on screen.
	document.addEventListener("change", function (event) {
		var field = event.target;
		if (!field || !field.matches || !field.matches("[data-wca-autosubmit]")) return;
		var form = field.form;
		// SPV decisions are not tied to a repository: the old view disabled the
		// Repository select and reset it to All when this kind is chosen.
		if (field.name === "kind" && field.value === "spv_message" && form) {
			var repo = form.querySelector('select[name="repo"]');
			if (repo) repo.value = "all";
		}
		if (form && form.requestSubmit) form.requestSubmit();
	});

	// A flag must carry a reason. Capture the submit before htmx's own listener
	// sees it, otherwise the request would already be in flight.
	document.addEventListener(
		"submit",
		function (event) {
			var form = event.target;
			if (!form || !form.matches || !form.matches("[data-wca-review-form]")) return;
			var submitter = event.submitter;
			if (!submitter || submitter.value !== "issue") return;
			var note = form.querySelector("[data-wca-issue-note]");
			if (!note || note.value.trim()) {
				var error = form.querySelector("[data-wca-form-error]");
				if (error) error.textContent = "";
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			var message = form.dataset.issueEmpty || "Describe the issue before submitting.";
			var error = form.querySelector("[data-wca-form-error]");
			if (error) error.textContent = message;
			var details = note.closest("details");
			if (details) details.open = true;
			note.focus();
		},
		true,
	);

	document.addEventListener("htmx:afterRequest", function (event) {
		if (event.detail && event.detail.successful) {
			var note = document.getElementById("wca-connection-note");
			if (note) note.remove();
		}
	});
})();
