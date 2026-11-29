export const STYLES_TAIL = `				vertical-align: top;
				overflow-wrap: anywhere;
			}
			.wca-md th { background: var(--dsw-alias-bg-module-platform); font: var(--dsw-font-markdown-table-head); }
			.wca-md td { font: var(--dsw-font-markdown-table); }

			/* Settings: one card per group, two-column rows. No rule between groups or rows. */
			.wca-settings { display: flex; flex-direction: column; gap: 12px; padding: 6px 0 16px; }
			.wca-settings-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
			.wca-settings-status {
				margin: 0;
				min-height: 20px;
				color: var(--dsw-alias-label-tertiary);
				font-size: 13px;
				line-height: 20px;
			}
			.wca-settings-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
			.wca-settings-status[data-tone="success"] { color: var(--dsw-alias-state-success-primary); }
			.wca-settings-summary {
				margin: 0;
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
			}
			.wca-settings-banner {
				box-sizing: border-box;
				display: flex;
				align-items: flex-start;
				justify-content: space-between;
				gap: 12px;
				margin: 0;
				padding: 10px 12px;
				border: .5px solid var(--dsw-alias-border-l2);
				border-left: 3px solid var(--dsw-alias-state-warn-primary);
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-module-platform);
				font-size: 13px;
				line-height: 20px;
			}
			.wca-settings-banner[data-tone="error"] { border-left-color: var(--dsw-alias-state-error-primary); }
			.wca-settings-banner[data-tone="info"] { border-left-color: var(--dsw-alias-state-business-primary); }
			.wca-settings-banners { display: flex; flex-direction: column; gap: 8px; }
			.wca-settings-banner-text { margin: 0; min-width: 0; overflow-wrap: anywhere; }
			.wca-settings-group {
				display: flex;
				flex-direction: column;
				gap: 4px;
				min-width: 0;
				padding: 14px 16px;
				border: 1px solid var(--dsw-alias-border-l2);
				border-radius: 16px;
				background: var(--dsw-alias-bg-layer-1);
			}
			.wca-settings-group-title {
				margin: 0 0 2px;
				color: var(--dsw-alias-label-secondary);
				font-size: 12px;
				line-height: 18px;
				font-weight: 600;
				letter-spacing: .02em;
			}
			.wca-setting {
				display: grid;
				grid-template-columns: minmax(0, 1.45fr) minmax(240px, 1fr);
				gap: 8px 28px;
				align-items: start;
				min-width: 0;
				padding: 12px 0;
			}
			.wca-setting[data-draft="true"] .wca-setting-label { color: var(--dsw-alias-label-primary); }
			.wca-setting-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
			.wca-setting-side {
				display: flex;
				flex-direction: column;
				align-items: flex-start;
				gap: 6px;
				min-width: 0;
			}
			.wca-setting-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
			.wca-setting-label { font-size: 14px; line-height: 20px; font-weight: 500; }
			.wca-setting-desc {
				margin: 0;
				color: var(--dsw-alias-label-secondary);
				font-size: 13px;
				line-height: 20px;
			}
			.wca-setting-effect,
			.wca-setting-recommended {
				margin: 0;
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
			}
			.wca-setting-recommended { color: var(--dsw-alias-label-secondary); }
			.wca-tech { display: block; }
			.wca-tech summary {
				display: inline-flex;
				align-items: center;
				justify-content: center;
				width: 18px;
				height: 18px;
				border: .5px solid var(--dsw-alias-border-l4);
				border-radius: 999px;
				background: var(--dsw-alias-bg-module-platform);
				color: var(--dsw-alias-label-secondary);
				font-size: 11px;
				font-weight: 600;
				line-height: 16px;
				cursor: pointer;
				list-style: none;
			}
			.wca-tech summary::-webkit-details-marker { display: none; }
			.wca-tech[open] summary { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l4); }
			.wca-tech-text {
				display: block;
				margin: 4px 0 0;
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
				overflow-wrap: anywhere;
			}
			.wca-setting-meta {
				margin: 0;
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
				font-variant-numeric: tabular-nums;
			}
			.wca-setting-values { display: flex; align-items: flex-end; gap: 10px 16px; flex-wrap: wrap; width: 100%; }
			.wca-input {
				box-sizing: border-box;
				height: 30px;
				min-width: 0;
				width: min(320px, 100%);
				padding: 0 8px;
				border: .5px solid var(--dsw-alias-border-l3);
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-base);
				color: var(--dsw-alias-label-primary);
				font: inherit;
				font-size: 13px;
				line-height: 20px;
			}
			.wca-input:disabled { opacity: .5; cursor: not-allowed; }
			.wca-switch {
				display: inline-flex;
				align-items: center;
				gap: 8px;
				font-size: 13px;
				line-height: 20px;
				cursor: pointer;
			}
			.wca-switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
			.wca-switch-track {
				position: relative;
				display: inline-block;
				width: 34px;
				height: 20px;
				border-radius: 999px;
				background: var(--dsw-alias-border-l3);
			}
			.wca-switch-track::after {
				content: "";
				position: absolute;
				top: 2px;
				left: 2px;
				width: 16px;
				height: 16px;
				border-radius: 50%;
				background: var(--dsw-alias-bg-layer-1);
				box-shadow: 0 1px 2px color-mix(in oklab, var(--dsw-alias-label-primary) 18%, transparent);
			}
			.wca-switch input:checked + .wca-switch-track { background: var(--dsw-alias-state-business-primary); }
			.wca-switch input:checked + .wca-switch-track::after { transform: translateX(14px); }
			.wca-switch input:focus-visible + .wca-switch-track {
				outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
				outline-offset: 2px;
			}
			.wca-setting-note {
				margin: 0;
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
				overflow-wrap: anywhere;
			}
			.wca-setting-error,
			.wca-template-error {
				margin: 0;
				min-height: 18px;
				color: var(--dsw-alias-state-error-primary);
				font-size: 12px;
				line-height: 18px;
				overflow-wrap: anywhere;
			}
			.wca-template {
				display: flex;
				flex-direction: column;
				gap: 8px;
				min-width: 0;
				padding: 12px;
				border: .5px solid var(--dsw-alias-border-l2);
				border-radius: var(--dsw-radius-md);
				background: var(--dsw-alias-bg-module-platform);
			}
			.wca-template-head { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
			.wca-template-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 600; }
			.wca-template-desc { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
			.wca-template-controls { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
			.wca-template-controls .wca-field { flex-direction: row; align-items: center; gap: 6px; }
			.wca-textarea {
				box-sizing: border-box;
				width: 100%;
				min-height: 120px;
				resize: vertical;
				padding: 8px 10px;
				border: .5px solid var(--dsw-alias-border-l4);
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-base);
				color: var(--dsw-alias-label-primary);
				font: var(--dsw-font-markdown-code-block-small);
				font-size: 12px;
				line-height: 19px;
			}
			.wca-textarea:read-only { opacity: .85; }
			.wca-textarea:disabled { opacity: .5; cursor: not-allowed; }
			.wca-template-meta {
				display: flex;
				align-items: baseline;
				justify-content: space-between;
				gap: 8px 16px;
				flex-wrap: wrap;
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
			}
			.wca-template-meta[data-over="true"] .wca-template-count { color: var(--dsw-alias-state-error-primary); }
			.wca-template-placeholders { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
			.wca-placeholders { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
			.wca-placeholder {
				padding: 1px 6px;
				border: .5px solid var(--dsw-alias-border-l2);
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-base);
				color: var(--dsw-alias-label-secondary);
				font: var(--dsw-font-markdown-code);
				font-size: 11px;
				line-height: 17px;
			}
			.wca-placeholder[data-required="true"] { border-color: var(--dsw-alias-border-l4); color: var(--dsw-alias-label-primary); }
			.wca-template-new { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
			.wca-settings-notes { display: flex; flex-direction: column; gap: 6px; padding: 4px 2px 0; }

			/* Hooks: one card per event. The card is a reading surface, not a control surface: the
			   only writable thing is a built-in row's display name, which goes through the same
			   revision-checked settings PUT as the Settings section. */
			.wca-hooks { display: flex; flex-direction: column; gap: 12px; padding: 6px 0 16px; }
			.wca-hooks-summary {
				display: flex;
				align-items: center;
				gap: 8px 14px;
				flex-wrap: wrap;
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
			}
			.wca-hooks-summary[data-off="true"] { color: var(--dsw-alias-state-warn-primary); }
			.wca-hooks-event {
				display: flex;
				flex-direction: column;
				gap: 10px;
				min-width: 0;
				padding: 16px;
				border: 1px solid var(--dsw-alias-border-l2);
				border-radius: 16px;
				background: var(--dsw-alias-bg-layer-1);
			}
			.wca-hooks-event-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
			.wca-hooks-event-title { margin: 0; font-size: 15px; font-weight: 500; line-height: 22px; }
			.wca-hooks-code {
				color: var(--dsw-alias-label-secondary);
				font: var(--dsw-font-markdown-code);
				font-size: 11px;
				line-height: 17px;
				overflow-wrap: anywhere;
			}
			.wca-hooks-badge {
				padding: 1px 7px;
				border-radius: 999px;
				background: var(--dsw-alias-bg-module-platform);
				color: var(--dsw-alias-label-secondary);
				font-size: 11px;
				line-height: 17px;
				white-space: nowrap;
			}
			.wca-hooks-explanation {
				margin: 0;
				color: var(--dsw-alias-label-secondary);
				font-size: 13px;
				line-height: 20px;
				overflow-wrap: anywhere;
			}
			.wca-hooks-explanation .wca-md,
			.wca-hooks-row-desc .wca-md,
			.wca-hooks-meta dd .wca-md { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
			.wca-hooks-explanation .wca-md p,
			.wca-hooks-row-desc .wca-md p,
			.wca-hooks-meta dd .wca-md p { margin: 0; }
			.wca-hooks-meta {
				display: grid;
				grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
				gap: 8px 20px;
				margin: 0;
			}
			.wca-hooks-meta div { min-width: 0; }
			.wca-hooks-meta dt {
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
				font-weight: 600;
			}
			.wca-hooks-meta dd {
				margin: 1px 0 0;
				color: var(--dsw-alias-label-secondary);
				font-size: 12px;
				line-height: 18px;
				overflow-wrap: anywhere;
			}
			.wca-hooks-payload summary,
			.wca-hooks-script summary {
				color: var(--dsw-alias-label-secondary);
				font-size: 12px;
				line-height: 18px;
				cursor: pointer;
			}
			.wca-hooks-payload ul { margin: 6px 0 0; padding-inline-start: 18px; }
			.wca-hooks-payload li {
				color: var(--dsw-alias-label-secondary);
				font-size: 12px;
				line-height: 18px;
				overflow-wrap: anywhere;
			}
			.wca-hooks-rows { display: flex; flex-direction: column; gap: 8px; }
			.wca-hooks-row {
				display: flex;
				flex-direction: column;
				gap: 6px;
				min-width: 0;
				padding: 10px 12px;
				border: .5px solid var(--dsw-alias-border-l3);
				border-radius: 12px;
				background: var(--dsw-alias-bg-base);
			}
			.wca-hooks-row-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
			.wca-hooks-row-name { font-size: 13px; line-height: 20px; font-weight: 500; overflow-wrap: anywhere; }
			.wca-hooks-row-desc,
			.wca-hooks-row-note {
				margin: 0;
				color: var(--dsw-alias-label-secondary);
				font-size: 12px;
				line-height: 18px;
				overflow-wrap: anywhere;
			}
			.wca-hooks-row-note { color: var(--dsw-alias-label-tertiary); }
			.wca-hooks-rename { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
			.wca-hooks-rename-label { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
			.wca-hooks-input {
				box-sizing: border-box;
				width: min(320px, 100%);
				height: 30px;
				padding: 0 8px;
				border: .5px solid var(--dsw-alias-border-l3);
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-base);
				color: var(--dsw-alias-label-primary);
				font: inherit;
				font-size: 13px;
				line-height: 20px;
			}
			.wca-hooks-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; }
			.wca-hooks-runs { display: flex; flex-direction: column; gap: 6px; }
			.wca-hooks-run {
				display: grid;
				grid-template-columns: 150px 150px minmax(0, 1fr) 84px auto;
				gap: 4px 10px;
				align-items: baseline;
				padding: 6px 8px;
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-module-platform);
				color: var(--dsw-alias-label-secondary);
				font-size: 12px;
				line-height: 18px;
			}
			.wca-hooks-run[data-status="ok"] .wca-hooks-run-status { color: var(--dsw-alias-state-success-primary); }
			.wca-hooks-run[data-status="failed"] .wca-hooks-run-status { color: var(--dsw-alias-state-error-primary); }
			.wca-hooks-run[data-status="timeout"] .wca-hooks-run-status { color: var(--dsw-alias-state-warn-primary); }
			.wca-hooks-run-status { font-weight: 600; }
			.wca-hooks-run-time,
			.wca-hooks-run-event,
			.wca-hooks-run-duration {
				color: var(--dsw-alias-label-tertiary);
				font-variant-numeric: tabular-nums;
			}
			.wca-hooks-run-name { min-width: 0; overflow-wrap: anywhere; }
			.wca-hooks-run-duration { text-align: end; }
			.wca-hooks-stderr {
				grid-column: 1 / -1;
				margin: 4px 0 0;
				padding: 8px;
				max-height: 140px;
				overflow: auto;
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-base);
				color: var(--dsw-alias-label-secondary);
				font: var(--dsw-font-markdown-code);
				font-size: 11px;
				line-height: 17px;
				white-space: pre-wrap;
				overflow-wrap: anywhere;
			}
			.wca-hooks-script pre {
				margin: 6px 0 0;
				padding: 8px;
				max-height: 180px;
				overflow: auto;
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-module-platform);
				color: var(--dsw-alias-label-secondary);
				font: var(--dsw-font-markdown-code);
				font-size: 11px;
				line-height: 17px;
				white-space: pre-wrap;
				overflow-wrap: anywhere;
			}
			.wca-hooks-add { display: flex; flex-direction: column; gap: 8px; padding-top: 2px; }
			.wca-hooks-prompt { display: flex; flex-direction: column; gap: 8px; }
			.wca-hooks-prompt-actions { display: flex; gap: 8px; flex-wrap: wrap; }
			.wca-hooks-prompt-text {
				margin: 0;
				padding: 12px;
				max-height: 360px;
				overflow: auto;
				border: .5px solid var(--dsw-alias-border-l3);
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-base);
				color: var(--dsw-alias-label-primary);
				font: var(--dsw-font-markdown-code);
				font-size: 12px;
				line-height: 18px;
				white-space: pre-wrap;
				overflow-wrap: anywhere;
				user-select: text;
			}
			@media (max-width: 760px) {
				.wca-hooks-run { grid-template-columns: minmax(0, 1fr) auto; }
				.wca-hooks-run-event,
				.wca-hooks-run-name { grid-column: 1 / -1; }
			}

			/* Fluid: token-only material and physical motion. This is the only block allowed to animate.
			   The page under a card is an opaque token surface, so a backdrop blur would blur nothing;
			   the material instead comes from a visible tinted wash, a tinted hairline border and a
			   two-layer shadow that reads as elevation on that surface. */
			.wca-page[data-wca-style="fluid"] {
				--wca-ease-enter: cubic-bezier(.22, 1, .36, 1);
				--wca-ease-exit: cubic-bezier(.4, 0, .2, 1);
				--wca-shadow-contact: 0 1px 2px color-mix(in oklab, var(--dsw-alias-label-primary) 10%, transparent);
				--wca-shadow-ambient: 0 16px 34px -18px color-mix(in oklab, var(--dsw-alias-label-primary) 38%, transparent);
				--wca-shadow-hover: 0 22px 44px -18px color-mix(in oklab, var(--dsw-alias-label-primary) 54%, transparent);
			}
			.wca-page[data-wca-style="fluid"] .wca-letter,
			.wca-page[data-wca-style="fluid"] .wca-settings-group,
			.wca-page[data-wca-style="fluid"] .wca-hooks-event {
				/* PR and SPV letters set --wca-tint; settings groups and any other surface fall back to
				   the info family, so every fluid card carries a wash instead of matching the page. */
				--wca-wash: var(--wca-tint, var(--dsw-alias-state-business-primary));
				border-color: color-mix(in oklab, var(--wca-wash) 24%, var(--dsw-alias-border-l2));
				background:
					linear-gradient(
						165deg,
						color-mix(in oklab, var(--wca-wash) 18%, var(--dsw-alias-bg-layer-1)),
						color-mix(in oklab, var(--wca-wash) 5%, var(--dsw-alias-bg-layer-1)) 52%,
						var(--dsw-alias-bg-layer-1)
					);
				box-shadow: var(--wca-shadow-contact), var(--wca-shadow-ambient);
				transition:
					box-shadow 220ms var(--wca-ease-enter),
					transform 220ms var(--wca-ease-enter),
					border-color 220ms var(--wca-ease-exit);
			}
			.wca-page[data-wca-style="fluid"] .wca-letter[data-draft="true"] {
				border-color: color-mix(in oklab, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l2));
			}
			.wca-page[data-wca-style="fluid"] .wca-letter:hover,
			.wca-page[data-wca-style="fluid"] .wca-settings-group:hover,
			.wca-page[data-wca-style="fluid"] .wca-hooks-event:hover {
				border-color: color-mix(in oklab, var(--wca-wash) 38%, var(--dsw-alias-border-l2));
				box-shadow: var(--wca-shadow-contact), var(--wca-shadow-hover);
				transform: translateY(-2px);
			}
			.wca-page[data-wca-style="fluid"] .wca-letter:active {
				box-shadow: var(--wca-shadow-contact);
				transform: translateY(0) scale(.998);
			}
			.wca-page[data-wca-style="fluid"] .wca-letter::before {
				transition: background-color 220ms var(--wca-ease-exit);
			}
			.wca-page[data-wca-style="fluid"] .wca-letter[data-status="approved"]:not(:hover):not(:active) { transform: translateY(1px); }
			.wca-page[data-wca-style="fluid"] .wca-status-pill[data-wipe="true"]::before { animation: wca-wipe 200ms var(--wca-ease-enter); }
			.wca-page[data-wca-style="fluid"] .wca-chevron,
			.wca-page[data-wca-style="fluid"] .wca-switch-track,
			.wca-page[data-wca-style="fluid"] .wca-switch-track::after {
				transition:
					transform 180ms var(--wca-ease-enter),
					background-color 180ms var(--wca-ease-exit);
			}
			.wca-page[data-wca-style="fluid"] .wca-btn,
			.wca-page[data-wca-style="fluid"] .wca-segment,
			.wca-page[data-wca-style="fluid"] .wca-tab,
			.wca-page[data-wca-style="fluid"] .wca-disclosure-toggle {
				transition:
					transform 120ms var(--wca-ease-enter),
					background-color 160ms var(--wca-ease-exit),
					color 160ms var(--wca-ease-exit),
					box-shadow 120ms var(--wca-ease-enter);
			}
			.wca-page[data-wca-style="fluid"] .wca-btn:active:not(:disabled),
			.wca-page[data-wca-style="fluid"] .wca-segment:active,
			.wca-page[data-wca-style="fluid"] .wca-tab:active {
				transform: scale(.985);
				box-shadow: none;
			}
			.wca-page[data-wca-style="fluid"] .wca-disclosure-body {
				transition:
					grid-template-rows 240ms var(--wca-ease-enter),
					opacity 240ms var(--wca-ease-exit),
					visibility 0s 240ms;
			}
			.wca-page[data-wca-style="fluid"] .wca-disclosure-body[data-open="true"] {
				transition:
					grid-template-rows 240ms var(--wca-ease-enter),
					opacity 240ms var(--wca-ease-exit),
					visibility 0s 0s;
			}
			.wca-page[data-wca-style="fluid"] .wca-disclosure-inner {
				transition: opacity 160ms var(--wca-ease-enter) 40ms;
			}
			/* Every letter animates in once on mount and on a browser refresh; the 30ms stagger comes
			   from the item's position, not from "this id is new", so an ordinary load moves too.
			   The marker is cleared on animation end so a later status re-render cannot replay it. */
			.wca-page[data-wca-style="fluid"] .wca-letter[data-arriving="true"] {
				animation: wca-arrive 280ms var(--wca-ease-enter) backwards;
				animation-delay: calc(var(--wca-new-index, 0) * 30ms);
			}
			.wca-page[data-wca-style="fluid"] .wca-letter[data-settling="true"] { animation: wca-settle 220ms var(--wca-ease-enter); }
			@keyframes wca-arrive {
				from { opacity: 0; transform: translateY(8px); }
				to { opacity: 1; transform: translateY(0); }
			}
			@keyframes wca-wipe {
				from { clip-path: inset(0 0 0 100%); }
				to { clip-path: inset(0 0 0 0); }
			}
			@keyframes wca-settle {
				0% { transform: translateY(0); }
				100% { transform: translateY(1px); }
			}
			.wca-page[data-wca-style="minimal"] .wca-letter,
			.wca-page[data-wca-style="minimal"] .wca-settings-group,
			.wca-page[data-wca-style="minimal"] .wca-hooks-event {
				background: var(--dsw-alias-bg-layer-1);
				box-shadow: none;
				animation: none;
			}
			/* Settings rows collapse where the wider frame is still close to the old 960px comfortable
			   width; going lower would squeeze the 240px control column on tablets. The removed day
			   rail no longer needs its own breakpoint. */
			@media (max-width: 1100px) {
				.wca-setting { grid-template-columns: minmax(0, 1fr); gap: 6px; }
				.wca-setting-side { width: 100%; }
			}
			@media (prefers-reduced-motion: reduce) {
				.wca-page,
				.wca-page *,
				.wca-page *::before,
				.wca-page *::after {
					animation: none !important;
					transition: none !important;
					scroll-behavior: auto !important;
				}
				.wca-page[data-wca-style="fluid"] .wca-letter:hover,
				.wca-page[data-wca-style="fluid"] .wca-settings-group:hover,
				.wca-page[data-wca-style="fluid"] .wca-hooks-event:hover { transform: none; }
			}
		`;
