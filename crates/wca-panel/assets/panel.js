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

	document.addEventListener("htmx:afterRequest", function (event) {
		if (event.detail && event.detail.successful) {
			var note = document.getElementById("wca-connection-note");
			if (note) note.remove();
		}
	});
})();
