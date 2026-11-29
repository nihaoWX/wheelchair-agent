export const STYLES_HEAD = `
			/* Layout is the same in every style. A variant block may change material, radius and motion,
			   never the structure; adding a third style is one more [data-wca-style] block. */
			.wca-page {
				/* The one width knob for the inbox and the settings page: both are children of this
				   page, so a single custom property moves both frames together and they cannot drift.
				   960 was the old frame; 1200 is the operator's 1.25x request. */
				--wca-content-max: 1200px;
				box-sizing: border-box;
				height: 100%;
				min-height: 100%;
				display: flex;
				flex-direction: column;
				align-items: center;
				gap: 22px;
				padding: 0 clamp(20px, 3.2vw, 40px) 48px;
				overflow: auto;
				color: var(--dsw-alias-label-primary);
			}
			.wca-page > * { width: 100%; max-width: var(--wca-content-max); }
			.wca-head {
				box-sizing: border-box;
				display: flex;
				align-items: flex-start;
				justify-content: space-between;
				gap: 16px;
				padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px));
			}
			.wca-title { margin: 0; font-size: 20px; font-weight: 500; line-height: 28px; }
			.wca-subtitle {
				margin: 4px 0 0;
				color: var(--dsw-alias-label-secondary);
				font-size: 13px;
				line-height: 20px;
			}
			.wca-nav { display: flex; align-items: center; gap: 12px; width: 100%; min-width: 0; }
			.wca-nav-label {
				flex: none;
				color: var(--dsw-alias-label-tertiary);
				font-size: 12px;
				line-height: 18px;
				font-weight: 600;
				letter-spacing: .02em;
			}
			.wca-tabs {
				display: flex;
				gap: 4px;
				width: fit-content;
				min-width: 0;
				overflow-x: auto;
				padding: 4px;
				border-radius: var(--dsw-radius-lg);
				background: var(--dsw-alias-bg-module-platform);
			}
			.wca-tab {
				height: 34px;
				padding: 0 12px;
				border: 0;
				border-radius: var(--dsw-radius-md);
				background: transparent;
				color: var(--dsw-alias-label-secondary);
				font: inherit;
				font-size: 14px;
				line-height: 20px;
				cursor: pointer;
				white-space: nowrap;
			}
			.wca-tab:hover { color: var(--dsw-alias-label-primary); }
			.wca-tab[aria-selected="true"] {
				border: .5px solid var(--dsw-alias-border-l3);
				background: var(--dsw-alias-bg-layer-3);
				color: var(--dsw-alias-label-primary);
				font-weight: 600;
			}
			.wca-tab:focus-visible,
			.wca-select:focus-visible,
			.wca-date:focus-visible,
			.wca-segment:focus-visible,
			.wca-btn:focus-visible,
			.wca-disclosure-toggle:focus-visible,
			.wca-comment:focus-visible,
			.wca-input:focus-visible,
			.wca-textarea:focus-visible,
			.wca-open:focus-visible,
			.wca-tech summary:focus-visible {
				outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
				outline-offset: 2px;
			}
			.wca-feature {
				box-sizing: border-box;
				min-width: 0;
				border: 0;
				background: transparent;
			}
			.wca-feature-head {
				box-sizing: border-box;
				display: flex;
				align-items: flex-start;
				justify-content: space-between;
				gap: 16px;
				padding: 0 2px 6px;
				flex-wrap: wrap;
			}
			.wca-feature-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
			.wca-feature-title { margin: 0; font-size: 16px; font-weight: 500; line-height: 24px; }
			.wca-feature-desc {
				margin: 0;
				color: var(--dsw-alias-label-tertiary);
				font-size: 13px;
				line-height: 20px;
			}
			.wca-toolbar {
				display: flex;
				align-items: center;
				justify-content: flex-end;
				gap: 10px;
				flex-wrap: wrap;
			}
			.wca-segmented {
				display: flex;
				align-items: center;
				gap: 2px;
				padding: 2px;
				border-radius: var(--dsw-radius-md);
				background: var(--dsw-alias-interactive-bg-hover);
			}
			.wca-segment {
				box-sizing: border-box;
				display: inline-flex;
				align-items: center;
				gap: 6px;
				height: 26px;
				padding: 0 9px;
				border: .5px solid transparent;
				border-radius: var(--dsw-radius-sm);
				background: transparent;
				color: var(--dsw-alias-label-secondary);
				font: inherit;
				font-size: 12px;
				line-height: 18px;
				cursor: pointer;
				white-space: nowrap;
			}
			.wca-segment:hover { color: var(--dsw-alias-label-primary); }
			.wca-segment[aria-pressed="true"] {
				border-color: var(--dsw-alias-border-l3);
				background: var(--dsw-alias-bg-layer-1);
				color: var(--dsw-alias-label-primary);
				font-weight: 500;
			}
			.wca-segment-count,
			.wca-template-count,
			.wca-diff { font-variant-numeric: tabular-nums; }
			.wca-segment-count { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
			.wca-filterbar {
				display: flex;
				align-items: flex-end;
				gap: 10px 16px;
				flex-wrap: wrap;
				padding: 4px 2px 2px;
			}
			.wca-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
			.wca-field-label { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
			.wca-select,
			.wca-date {
				box-sizing: border-box;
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
			.wca-select:disabled { opacity: .5; cursor: not-allowed; }
			.wca-date { color-scheme: light dark; }
			.wca-hint {
				margin: 0;
				color: var(--dsw-alias-label-secondary);
				font-size: 12px;
				line-height: 18px;
			}
			.wca-feature-body { display: flex; flex-direction: column; min-width: 0; }
			.wca-status {
				margin: 12px 2px 0;
				min-height: 20px;
				color: var(--dsw-alias-label-tertiary);
				font-size: 13px;
				line-height: 20px;
			}
			.wca-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }

			/* Inbox: one card per letter; days are separated by spacing only. Each card carries its
			   own timestamp, so there is no date rail and no empty column on the left. */
			.wca-days { display: flex; flex-direction: column; gap: 24px; padding-top: 10px; }
			.wca-day { display: flex; flex-direction: column; min-width: 0; }
			.wca-cards { display: flex; flex-direction: column; gap: 12px; min-width: 0; }

			.wca-letter {
				position: relative;
				box-sizing: border-box;
				display: flex;
				flex-direction: column;
				gap: 10px;
				min-width: 0;
				padding: 14px 16px 14px 18px;
				border: 1px solid var(--dsw-alias-border-l2);
				border-radius: 8px;
				background: var(--dsw-alias-bg-layer-1);
				overflow: hidden;
			}
			.wca-letter::before {
				content: "";
				position: absolute;
				inset-block: 0;
				inset-inline-start: 0;
				width: 4px;
				background: var(--wca-spine, var(--dsw-alias-label-tertiary));
			}
			.wca-letter[data-kind="project"] { --wca-spine: var(--dsw-alias-state-business-primary); }
			.wca-project-workers { display: flex; flex-direction: column; gap: 10px; padding-top: 4px; }
			.wca-project-worker {
				display: flex;
				flex-direction: column;
				gap: 5px;
				padding-top: 10px;
				border-top: 1px solid var(--dsw-alias-border-l2);
			}
			.wca-project-worker:first-child { border-top: 0; padding-top: 0; }
			.wca-project-worker-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
			.wca-project-worker-head strong { font-size: 13px; font-weight: 600; }
			.wca-project-jump { margin-top: 2px; }
			.wca-project-jump a { color: var(--dsw-alias-state-business-primary); text-decoration: none; }
			.wca-project-jump a:hover { text-decoration: underline; }
			.wca-project-path {
				font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
				font-size: 12px;
				overflow-wrap: anywhere;
			}
			.wca-project-running {
				margin: 0;
				padding-left: 18px;
				color: var(--dsw-alias-label-secondary);
				font-size: 13px;
				line-height: 20px;
			}
			.wca-project-running li { overflow-wrap: anywhere; }
			.wca-letter[data-kind="pr"] { --wca-tint: var(--dsw-alias-button-primary-fill); }
			.wca-letter[data-kind="spv_message"] {
				--wca-tint: var(--dsw-alias-state-business-primary);
				border-radius: 14px;
				padding-inline: 22px 20px;
			}
			.wca-letter[data-kind="spv_message"]::before { width: 5px; }
			.wca-letter[data-status="pending"] { --wca-spine: color-mix(in oklab, var(--dsw-alias-label-tertiary) 72%, transparent); }
			.wca-letter[data-status="approved"] { --wca-spine: var(--dsw-alias-state-success-primary); }
			.wca-letter[data-status="issue"] { --wca-spine: var(--dsw-alias-state-error-primary); }
			.wca-letter[data-status="approved"] .wca-letter-title {
				color: var(--dsw-alias-label-secondary);
				font-weight: 500;
			}
			.wca-letter[data-draft="true"] { border-color: color-mix(in oklab, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l2)); }
			.wca-letter-head {
				display: flex;
				align-items: center;
				justify-content: space-between;
				gap: 10px;
			}
			.wca-letter-origin { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
			.wca-letter-glyph { display: inline-flex; flex: none; color: var(--dsw-alias-label-tertiary); }
			.wca-kind {
				color: var(--dsw-alias-label-tertiary);
				font-size: 11px;
				line-height: 16px;
				font-weight: 600;
				letter-spacing: .04em;
				text-transform: uppercase;
			}
			.wca-state-tag { font-weight: 400; }
			.wca-repo { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
			.wca-repo strong { color: var(--dsw-alias-label-primary); font-weight: 500; }
			.wca-letter-title { margin: 0; font-size: 15px; font-weight: 600; line-height: 22px; }
			.wca-meta {
				display: flex;
				align-items: baseline;
				gap: 10px;
				margin: 0;
				color: var(--dsw-alias-label-tertiary);
				font-size: 13px;
				line-height: 20px;
			}
			.wca-meta-diff { min-width: 0; }
			.wca-letter-time {
				flex: none;
				margin-inline-start: auto;
				color: var(--dsw-alias-label-tertiary);
				font-variant-numeric: tabular-nums;
				white-space: nowrap;
			}
			.wca-diff { font: var(--dsw-font-markdown-code-block-small); }
			.wca-added { color: var(--dsw-alias-state-success-primary); }
			.wca-removed { color: var(--dsw-alias-state-error-primary); }
			.wca-letter-body {
				display: flex;
				flex-direction: column;
				gap: 8px;
				min-width: 0;
				padding-top: 10px;
			}
			.wca-letter-foot .wca-form { flex: 1 1 260px; }
			.wca-letter-foot {
				display: flex;
				align-items: center;
				justify-content: space-between;
				gap: 10px;
				flex-wrap: wrap;
				margin-top: auto;
				padding-top: 2px;
			}
			.wca-tag {
				display: inline-flex;
				align-items: center;
				border-radius: 999px;
				padding: 1px 8px;
				font-size: 11px;
				line-height: 17px;
				font-weight: 500;
				white-space: nowrap;
			}
			.wca-tag[data-tone="success"] {
				background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
				color: var(--dsw-alias-state-success-primary);
			}
			.wca-tag[data-tone="info"] {
				background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);
				color: var(--dsw-alias-state-business-primary);
			}
			.wca-tag[data-tone="warning"] {
				background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
				color: var(--dsw-alias-state-warn-primary);
			}
			.wca-tag[data-tone="danger"] {
				background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
				color: var(--dsw-alias-state-error-primary);
			}
			.wca-tag[data-tone="neutral"] {
				background: var(--dsw-alias-bg-module-platform);
				color: var(--dsw-alias-label-secondary);
			}
			.wca-status-pill {
				position: relative;
				isolation: isolate;
				display: inline-flex;
				align-items: center;
				flex: none;
				padding: 1px 8px;
				border-radius: 999px;
				font-size: 11px;
				line-height: 17px;
				font-weight: 500;
				white-space: nowrap;
			}
			.wca-status-pill::before {
				content: "";
				position: absolute;
				inset: 0;
				z-index: -1;
				border-radius: inherit;
				background: var(--wca-pill, var(--dsw-alias-bg-module-platform));
			}
			.wca-status-pill[data-tone="pending"] {
				color: var(--dsw-alias-label-tertiary);
				--wca-pill: var(--dsw-alias-bg-module-platform);
			}
			.wca-status-pill[data-tone="success"] {
				color: var(--dsw-alias-state-success-primary);
				--wca-pill: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
			}
			.wca-status-pill[data-tone="danger"] {
				color: var(--dsw-alias-state-error-primary);
				--wca-pill: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
			}
			.wca-btn {
				box-sizing: border-box;
				display: inline-flex;
				align-items: center;
				justify-content: center;
				gap: 4px;
				height: 28px;
				padding: 0 10px;
				border: 0;
				border-radius: var(--dsw-radius-sm);
				background: transparent;
				color: var(--dsw-alias-label-primary);
				font: inherit;
				font-size: 12px;
				line-height: 18px;
				cursor: pointer;
			}
			.wca-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
			.wca-btn:disabled { opacity: .4; cursor: not-allowed; }
			.wca-btn[data-variant="primary"] {
				background: var(--dsw-alias-button-primary-fill);
				color: var(--dsw-alias-label-primary-foreground);
			}
			.wca-btn[data-variant="primary"]:hover:not(:disabled) {
				background: var(--dsw-alias-button-primary-hover);
			}
			.wca-btn[data-variant="outline"] { border: .5px solid var(--dsw-alias-border-l3); }
			.wca-disclosure { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
			.wca-disclosure-toggle {
				display: inline-flex;
				align-items: center;
				gap: 6px;
				width: fit-content;
				padding: 2px 0;
				border: 0;
				background: none;
				color: var(--dsw-alias-label-secondary);
				font: inherit;
				font-size: 13px;
				line-height: 20px;
				cursor: pointer;
			}
			.wca-disclosure-toggle:hover { color: var(--dsw-alias-label-primary); }
			.wca-chevron { flex: none; }
			.wca-chevron[data-open="true"] { transform: rotate(90deg); }
			.wca-disclosure-body {
				display: grid;
				grid-template-rows: 0fr;
				opacity: 0;
				visibility: hidden;
				min-width: 0;
			}
			.wca-disclosure-body[data-open="true"] { grid-template-rows: 1fr; opacity: 1; visibility: visible; }
			.wca-disclosure-inner { min-height: 0; overflow: hidden; min-width: 0; opacity: 0; }
			.wca-disclosure-body[data-open="true"] .wca-disclosure-inner { opacity: 1; }
			.wca-reviews { display: flex; flex-direction: column; gap: 8px; }
			.wca-reviews-title { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
			.wca-review {
				padding: 8px 10px;
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-module-platform);
			}
			.wca-review-head { display: flex; align-items: center; gap: 8px; font-size: 12px; line-height: 18px; }
			.wca-review-time { color: var(--dsw-alias-label-tertiary); }
			.wca-review-text {
				margin: 2px 0 0;
				white-space: pre-wrap;
				overflow-wrap: anywhere;
				font-size: var(--dsh-content-font-size-secondary, 13px);
				line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
			}
			.wca-form { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
			.wca-issue-box {
				display: flex;
				flex-direction: column;
				gap: 8px;
				padding: 10px;
				border: .5px solid var(--dsw-alias-border-l2);
				border-radius: var(--dsw-radius-md);
				background: var(--dsw-alias-bg-module-platform);
			}
			.wca-comment {
				box-sizing: border-box;
				width: 100%;
				min-height: 64px;
				resize: vertical;
				padding: 8px 10px;
				border: .5px solid var(--dsw-alias-border-l4);
				border-radius: var(--dsw-radius-sm);
				background: var(--dsw-alias-bg-base);
				color: var(--dsw-alias-label-primary);
				font: inherit;
				font-size: 13px;
				line-height: 20px;
			}
			.wca-comment::placeholder { color: var(--dsw-alias-label-dimmed); }
			.wca-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
			.wca-form-error {
				margin: 0;
				min-height: 18px;
				color: var(--dsw-alias-state-error-primary);
				font-size: 12px;
				line-height: 18px;
			}
			.wca-open {
				width: fit-content;
				color: var(--dsw-alias-link);
				font-size: 13px;
				line-height: 20px;
				text-decoration: none;
			}
			.wca-open:hover { text-decoration: underline; }
			.wca-empty { margin: 16px 2px 8px; color: var(--dsw-alias-label-tertiary); font-size: 13px; line-height: 20px; }

			/* Markdown body: type, spacing and code surfaces follow the host Markdown. */
			.wca-md {
				min-width: 0;
				overflow-wrap: anywhere;
				font: var(--dsw-font-markdown-base);
				color: var(--dsw-alias-label-primary);
			}
			.wca-md > :first-child { margin-top: 0; }
			.wca-md > :last-child { margin-bottom: 0; }
			.wca-md strong { font-weight: 600; }
			.wca-md h1 { font: var(--dsw-font-markdown-h1); margin: 24px 0 12px; }
			.wca-md h2 { font: var(--dsw-font-markdown-h2); margin: 22px 0 10px; }
			.wca-md h3 { font: var(--dsw-font-markdown-h3); margin: 20px 0 8px; }
			.wca-md h4 { font: var(--dsw-font-markdown-h4); margin: 16px 0 6px; }
			.wca-md :is(h5, h6) { font: var(--dsw-font-markdown-base-strong); margin: 14px 0 6px; }
			.wca-md p { margin: 12px 0; }
			.wca-md :where(ul, ol) { margin: 12px 0; padding-left: 22px; }
			.wca-md li:not(:first-child) { margin-top: 4px; }
			.wca-md li::marker { color: var(--dsw-alias-label-secondary); }
			.wca-md li > :where(ul, ol) { margin-top: 4px; }
			.wca-md a { color: var(--dsw-alias-link); font-weight: 500; text-decoration: none; }
			.wca-md a:hover { text-decoration: underline; text-underline-offset: 3px; }
			.wca-md :not(pre) > code {
				font: var(--dsw-font-markdown-code);
				font-size: .875em;
				background: var(--dsw-alias-markdown-inline-code);
				border: .5px solid var(--dsw-alias-border-l1);
				border-radius: var(--dsw-radius-sm);
				padding: 0 5px;
			}
			.wca-md pre {
				margin: 12px 0;
				padding: 12px 14px;
				overflow: auto;
				border: .5px solid var(--dsw-alias-border-l1);
				border-radius: var(--dsw-radius-lg);
				background: var(--dsw-alias-markdown-code-block);
				color: var(--dsw-alias-label-primary);
				font: var(--dsw-font-markdown-code-block-small);
			}
			.wca-md pre code { font: inherit; background: none; border: 0; padding: 0; }
			.wca-md blockquote {
				margin: 12px 0;
				padding-left: 14px;
				border-left: 2px solid var(--dsw-alias-label-caption);
				color: var(--dsw-alias-label-secondary);
			}
			.wca-md hr { height: .5px; margin: 20px 0; border: 0; background: var(--dsw-alias-border-l2); }
			.wca-md .wca-table-scroll { max-width: 100%; overflow-x: auto; overscroll-behavior-x: contain; }
			.wca-md table { border-collapse: collapse; width: max-content; max-width: 100%; }
			.wca-md th,
			.wca-md td {
				max-width: min(30vw, 320px);
				padding: 8px 12px;
				border: .5px solid var(--dsw-alias-border-l2);
				text-align: start;
`;
