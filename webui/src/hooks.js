import { Markdown } from './markdown.js'

		/** Format one recorded run time; an unparseable timestamp is shown verbatim instead of "Invalid Date". */
		export function hookRunTime(at) {
			if (typeof at !== "string" || at === "") return "";
			const date = new Date(at);
			if (!Number.isFinite(date.getTime())) return at;
			return date.toLocaleString(undefined, {
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hour12: false
			});
		}

		/**
		* The full `hooks.labels` object a rename PUT must send: the server replaces the whole map, so
		* omitting the other overrides would silently drop them. An empty or default label removes the
		* override and restores `defaultLabel`.
		*/
		export function nextHookLabels(view, row, draft) {
			const labels = { ...(view?.labels ?? {}) };
			const value = String(draft ?? "").trim();
			if (value === "" || value === String(row?.defaultLabel ?? "")) delete labels[String(row?.id ?? "")];
			else labels[String(row?.id ?? "")] = value;
			return labels;
		}

		/** Mirror the server's label rules for inline feedback; the server still owns the final check. */
		export function hookLabelError(label, t) {
			const value = String(label ?? "").trim();
			if (value.length > 120) return t("hooks.rename.error.long");
			if (/[\u0000-\u001f\u007f]/.test(value)) return t("hooks.rename.error.control");
			return "";
		}

		export function hookStatusText(t, status) {
			const known = new Set(["ok", "failed", "timeout", "paused"]);
			return t(`hooks.run.${known.has(status) ? status : "failed"}`);
		}

		/** One row of the "last N runs" list; stderr is already trimmed and capped server-side. */
		export function HookRunRow(props) {
			const t = props.t;
			const run = props.run;
			const detail = run.stderrTail !== "" ? run.stderrTail : run.error ?? "";
			return jsxs(
				"div",
				{
					className: "wca-hooks-run",
					"data-status": run.status,
					children: [
						jsx("span", { className: "wca-hooks-run-time", children: hookRunTime(run.at) }, "time"),
						jsx("code", { className: "wca-hooks-run-event", children: run.event }, "event"),
						jsx(
							"span",
							{
								className: "wca-hooks-run-name",
								children: run.name ?? t("hooks.run.pausedName")
							},
							"name"
						),
						jsx("span", { className: "wca-hooks-run-status", children: hookStatusText(t, run.status) }, "status"),
						jsx(
							"span",
							{
								className: "wca-hooks-run-duration",
								children: run.durationMs === null ? "" : t("hooks.run.duration", { ms: run.durationMs })
							},
							"duration"
						),
						detail === ""
							? null
							: jsx("pre", { className: "wca-hooks-stderr", children: detail }, "stderr")
					]
				},
				props.rowKey
			);
		}

		/** A compact "last run" line inside a row (the full list lives at the card foot). */
		export function HookRunLine(props) {
			const t = props.t;
			const run = props.run;
			if (run === null) return null;
			return jsxs(
				"p",
				{
					className: "wca-hooks-row-note",
					children: [
						jsx("span", { children: t("hooks.run.last") }, "label"),
						jsx("span", { children: hookStatusText(t, run.status) }, "status"),
						run.durationMs === null
							? null
							: jsx("span", { children: ` · ${t("hooks.run.duration", { ms: run.durationMs })}` }, "duration")
					]
				},
				"last"
			);
		}

		/**
		* One event card: meaning, payload, built-in and custom rows, last five runs, and the "Add"
		* disclosure. Every prose field comes from the host snapshot, which renders `hook-events.js`;
		* this component never retypes an event explanation or a prompt.
		*/
		export function HookEvent(props) {
			const t = props.t;
			const event = props.event;
			const view = props.view;
			const rows = Array.isArray(event.rows) ? event.rows : [];
			const customRows = Array.isArray(event.customRows) ? event.customRows : [];
			const runs = Array.isArray(event.lastRuns) ? event.lastRuns : [];
			const open = props.openPrompt === event.id;
			const copied = props.copied === event.id;
			const renderBuiltin = row => {
				const draft = Object.hasOwn(props.labelDrafts, row.id) ? props.labelDrafts[row.id] : row.label;
				const trimmed = String(draft ?? "").trim();
				const changed = row.renamed ? trimmed !== row.label : trimmed !== "" && trimmed !== row.label;
				const error = String(props.rowErrors[row.id] ?? "");
				const saving = props.savingId === row.id;
				return jsxs(
					"div",
					{
						className: "wca-hooks-row",
						"data-kind": "builtin",
						"data-row-id": row.id,
						children: [
							jsxs(
								"div",
								{
									className: "wca-hooks-row-head",
									children: [
										jsx("span", { className: "wca-hooks-row-name", children: row.label }, "name"),
										jsx("code", { className: "wca-hooks-code", children: row.id }, "id"),
										jsx("span", { className: "wca-hooks-badge", children: t("hooks.row.core") }, "core"),
										row.renamed
											? jsx("span", { className: "wca-hooks-badge", children: t("hooks.row.renamed") }, "renamed")
											: null
									]
								},
								"head"
							),
							row.description === undefined
								? null
								: jsx(
										"div",
										{
											className: "wca-hooks-row-desc",
											children: jsx(Markdown, { text: row.description }, "markdown")
										},
										"desc"
									),
							jsx("p", { className: "wca-hooks-row-note", children: t("hooks.row.notCancellable") }, "core-note"),
							row.template === undefined
								? null
								: jsxs(
										"p",
										{
											className: "wca-hooks-row-note",
											children: [
												jsx("span", { children: t("hooks.row.template", { template: `\`${row.template}\`` }) }, "text"),
												jsx(
													"button",
													{
														type: "button",
														className: "wca-btn",
														"data-variant": "outline",
														onClick: () => props.onNavigate("settings", "templates"),
														children: t("hooks.row.openTemplates")
													},
													"open"
												)
											]
										},
										"template"
									),
							row.pointer === undefined
								? null
								: jsx(
										"p",
										{
											className: "wca-hooks-row-note",
											children: t("hooks.row.pointer", { pointer: `\`${row.pointer}\`` })
										},
										"pointer"
									),
							jsxs(
								"div",
								{
									className: "wca-hooks-rename",
									children: [
										jsx("label", { className: "wca-hooks-rename-label", htmlFor: `wca-hook-label-${row.id}`, children: t("hooks.rename.label") }, "label"),
										jsx("input", {
											id: `wca-hook-label-${row.id}`,
											className: "wca-hooks-input",
											type: "text",
											value: draft,
											maxLength: 120,
											placeholder: row.defaultLabel,
											"aria-invalid": error !== "",
											disabled: saving,
											onChange: change => props.onLabelDraft(row.id, change.target.value)
										}, "input"),
										jsx(
											"button",
											{
												type: "button",
												className: "wca-btn",
												"data-variant": "outline",
												disabled: !changed || saving || props.savingId !== "" || props.conflict === true,
												onClick: () => props.onSaveLabel(row, draft),
												children: saving ? t("hooks.rename.saving") : t("hooks.rename.save")
											},
											"save"
										)
									]
								},
								"rename"
							),
							row.renamed
								? jsx("p", { className: "wca-hooks-row-note", children: t("hooks.row.defaultLabel", { label: row.defaultLabel }) }, "default")
								: null,
							error === "" ? null : jsx("p", { className: "wca-hooks-error", role: "alert", children: error }, "error"),
							jsx("p", { className: "wca-hooks-row-note", children: t("hooks.row.renamable") }, "rename-note"),
							jsx(HookRunLine, { t, run: row.lastRun ?? null }, "last")
						]
					},
					row.id
				);
			};
			const renderCustom = row =>
				jsxs(
					"div",
					{
						className: "wca-hooks-row",
						"data-kind": "custom",
						"data-row-id": row.id,
						children: [
							jsxs(
								"div",
								{
									className: "wca-hooks-row-head",
									children: [
										jsx("span", { className: "wca-hooks-row-name", children: row.name }, "name"),
										jsx("code", { className: "wca-hooks-code", children: row.id }, "id"),
										jsx(
											"span",
											{
												className: "wca-hooks-badge",
												children: row.enabled === false ? t("hooks.row.disabled") : t("hooks.row.enabled")
											},
											"enabled"
										)
									]
								},
								"head"
							),
							jsxs(
								"details",
								{
									className: "wca-hooks-script",
									children: [
										jsx("summary", { children: t("hooks.row.script") }, "summary"),
										jsx("pre", { children: row.script }, "script")
									]
								},
								"script"
							),
							jsx(HookRunLine, { t, run: row.lastRun ?? null }, "last")
						]
					},
					row.id
				);
			return jsxs(
				"article",
				{
					className: "wca-hooks-event",
					"data-event-id": event.id,
					children: [
						jsxs(
							"div",
							{
								className: "wca-hooks-event-head",
								children: [
									jsx("code", { className: "wca-hooks-code", children: event.id }, "id"),
									jsx("h3", { className: "wca-hooks-event-title", children: event.title }, "title"),
									jsx("span", { className: "wca-hooks-badge", children: t("hooks.event.rows", { count: rows.length + customRows.length }) }, "count"),
									jsx(
										"span",
										{
											className: "wca-hooks-badge",
											children: event.repeatable ? t("hooks.event.repeatable") : t("hooks.event.once")
										},
										"repeat"
									)
								]
							},
							"head"
						),
						jsx(
							"div",
							{
								className: "wca-hooks-explanation",
								children: jsx(Markdown, { text: event.explanation }, "markdown")
							},
							"explanation"
						),
						jsxs(
							"dl",
							{
								className: "wca-hooks-meta",
								children: [
									jsxs(
										"div",
										{
											children: [
												jsx("dt", { children: t("hooks.event.when") }, "label"),
												jsx("dd", { children: jsx(Markdown, { text: event.when }, "markdown") }, "value")
											]
										},
										"when"
									),
									jsxs(
										"div",
										{
											children: [
												jsx("dt", { children: t("hooks.event.repeat") }, "label"),
												jsx(
													"dd",
													{
														children: jsx(
															Markdown,
															{
																text: `${event.repeatable ? t("hooks.event.repeatable") : t("hooks.event.once")} ${event.repeatNote}`
															},
															"markdown"
														)
													},
													"value"
												)
											]
										},
										"repeat"
									)
								]
							},
							"meta"
						),
						jsxs(
							"details",
							{
								className: "wca-hooks-payload",
								children: [
									jsx("summary", { children: t("hooks.event.payload", { count: event.payload.length }) }, "summary"),
									jsx(
										"ul",
										{
											children: event.payload.map(field =>
												jsxs(
													"li",
													{
														children: [
															jsx("code", { children: field.name }, "name"),
															" ",
															jsx("span", { children: field.description }, "desc")
														]
													},
													field.name
												)
											)
										},
										"list"
									)
								]
							},
							"payload"
						),
						jsxs(
							"div",
							{
								className: "wca-hooks-rows",
								children: [
									jsx("p", { className: "wca-hooks-row-note", children: t("hooks.event.rows", { count: rows.length + customRows.length }) }, "label"),
									...rows.map(renderBuiltin),
									...customRows.map(renderCustom),
									rows.length + customRows.length === 0
										? jsx("p", { className: "wca-hooks-row-note", children: t("hooks.event.noRows") }, "empty")
										: null
								]
							},
							"rows"
						),
						jsxs(
							"div",
							{
								className: "wca-hooks-runs",
								children: [
									jsx("p", { className: "wca-hooks-row-note", children: t("hooks.event.history", { count: view.runLimit }) }, "label"),
									runs.length === 0
										? jsx("p", { className: "wca-hooks-row-note", children: t("hooks.event.noRuns") }, "empty")
										: runs.map((run, index) => jsx(HookRunRow, { t, run, rowKey: `${event.id}-${index}` }, `${event.id}-${index}`))
								]
							},
							"runs"
						),
						jsxs(
							"div",
							{
								className: "wca-hooks-add",
								children: [
									jsx(
										"button",
										{
											type: "button",
											className: "wca-btn",
											"data-variant": "outline",
											"aria-expanded": open,
											onClick: () => props.onTogglePrompt(event.id),
											children: open ? t("hooks.prompt.close") : t("hooks.prompt.add")
										},
										"toggle"
									),
									open
										? jsxs(
												"div",
												{
													className: "wca-hooks-prompt",
													children: [
														jsx("p", { className: "wca-hint", children: t("hooks.prompt.hint") }, "hint"),
														jsxs(
															"div",
															{
																className: "wca-hooks-prompt-actions",
																children: [
																	jsx(
																		"button",
																		{
																			type: "button",
																			className: "wca-btn",
																			"data-variant": "primary",
																			onClick: () => props.onCopyPrompt(event),
																			children: copied ? t("hooks.prompt.copied") : t("hooks.prompt.copy")
																		},
																		"copy"
																	)
																]
															},
															"actions"
														),
														jsx(
															"pre",
															{
																className: "wca-hooks-prompt-text",
																tabIndex: 0,
																children: event.prompt
															},
															"text"
														)
													]
												},
												"prompt"
											)
										: null
								]
							},
							"add"
						)
					]
				},
				event.id
			);
		}
