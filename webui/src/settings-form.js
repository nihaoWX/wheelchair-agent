import { SETTING_LIMITS, SETTING_SOURCE_KEYS, presetNameError, settingText, templateDraftText } from './settings-model.js'
		/** The localized label of an enum value, falling back to the raw value. */
		export function enumLabel(t, value) {
			const key = `settings.style.${value}`;
			const label = t(key);
			return label === key ? value : label;
		}

		/**
		* One two-column setting row: what it is, what changes if you touch it and the recommended value on
		* the left, the control plus effective/default and Reset on the right. The technical detail stays
		* behind a `?` so the row reads in plain language first.
		*/
		export function SettingRow(props) {
			const t = props.t;
			const row = props.row;
			const overridden = Array.isArray(row.overridden) ? row.overridden : [];
			const sourceKey = SETTING_SOURCE_KEYS[row.source] ?? SETTING_SOURCE_KEYS.default;
			const layers = overridden
				.map(
					(entry) =>
						`${t(SETTING_SOURCE_KEYS[entry.source] ?? SETTING_SOURCE_KEYS.default)} = ${settingText(t, entry.value)}`
				)
				.join(" · ");
			const envNote =
				row.env !== null &&
				row.env !== undefined &&
				row.env.present === true &&
				row.source !== "env" &&
				!overridden.some((entry) => entry.source === "env")
					? t("settings.envIgnored", { name: row.env.name, value: String(row.env.value ?? "") })
					: "";
			const label = t(`setting.${row.key}.label`);
			const description = t(`setting.${row.key}.desc`);
			const changes = t(`setting.${row.key}.changes`);
			const recommended = t(`setting.${row.key}.recommended`);
			const technical = t(`setting.${row.key}.tech`);
			const options = Array.isArray(row.options) ? row.options : undefined;
			const boolean = typeof row.value === "boolean";
			const numeric = typeof row.value === "number";
			const inputId = `wca-setting-${row.key}`;
			let control;
			if (options !== undefined) {
				control = jsx(
					"select",
					{
						id: inputId,
						className: "wca-select",
						value: props.draft,
						disabled: props.saving,
						"aria-label": label,
						onChange: (event) => props.onChange(event.target.value),
						children: options.map((value) =>
							jsx("option", { value, children: enumLabel(t, value) }, value)
						)
					},
					"control"
				);
			} else if (boolean) {
				control = jsxs(
					"label",
					{
						className: "wca-switch",
						htmlFor: inputId,
						children: [
							jsx(
								"input",
								{
									id: inputId,
									type: "checkbox",
									checked: props.draft === "true",
									disabled: props.saving,
									onChange: (event) => props.onChange(event.target.checked ? "true" : "false")
								},
								"check"
							),
							jsx("span", { className: "wca-switch-track", "aria-hidden": "true" }, "track"),
							jsx("span", { children: props.draft === "true" ? t("settings.on") : t("settings.off") }, "text")
						]
					},
					"control"
				);
			} else {
				const limit = SETTING_LIMITS[row.key];
				control = jsx(
					"input",
					{
						id: inputId,
						className: "wca-input",
						type: numeric ? "number" : "text",
						inputMode: numeric ? "numeric" : undefined,
						step: numeric ? 1 : undefined,
						min: numeric && limit !== undefined ? limit.min : undefined,
						max: numeric && limit !== undefined ? limit.max : undefined,
						spellCheck: false,
						autoComplete: "off",
						value: props.draft,
						disabled: props.saving,
						"aria-label": label,
						onChange: (event) => props.onChange(event.target.value)
					},
					"control"
				);
			}
			return jsxs(
				"div",
				{
					className: "wca-setting",
					"data-setting": row.key,
					"data-draft": props.draftChanged ? "true" : "false",
					children: [
						jsxs(
							"div",
							{
								className: "wca-setting-main",
								children: [
									jsxs(
										"div",
										{
											className: "wca-setting-title",
											children: [
												jsx("span", { className: "wca-setting-label", children: label }, "label"),
												jsx("span", { className: "wca-tag", "data-tone": "neutral", children: t(sourceKey) }, "source"),
												props.draftChanged
													? jsx(
															"span",
															{
																className: "wca-tag",
																"data-tone": "warning",
																title: t("settings.draftHint"),
																children: t("settings.draftTag")
															},
															"draft"
													  )
													: null
											]
										},
										"title"
									),
									jsx("p", { className: "wca-setting-desc", children: description }, "desc"),
									jsx("p", { className: "wca-setting-effect", children: changes }, "changes"),
									jsx("p", { className: "wca-setting-recommended", children: recommended }, "recommended"),
									jsxs(
										"details",
										{
											className: "wca-tech",
											children: [
												jsx("summary", { "aria-label": t("settings.tech"), children: "?" }, "summary"),
												jsx("span", { className: "wca-tech-text", children: technical }, "text")
											]
										},
										"tech"
									)
								]
							},
							"main"
						),
						jsxs(
							"div",
							{
								className: "wca-setting-side",
								children: [
									jsx("div", { className: "wca-setting-values", children: control }, "values"),
									jsx(
										"p",
										{
											className: "wca-setting-meta",
											children: `${t("settings.effective", { value: settingText(t, row.value) })} · ${t("settings.defaultValue", {
												value: settingText(t, row.default)
											})}`
										},
										"meta"
									),
									jsx(
										"button",
										{
											type: "button",
											className: "wca-btn",
											"data-variant": "outline",
											disabled: props.saving || row.source === "default" || props.pendingReset,
											onClick: props.onReset,
											children: t("settings.reset")
										},
										"reset"
									),
									props.pendingReset
										? jsx("p", { className: "wca-setting-note", children: t("settings.resetStaged") }, "staged")
										: null,
									overridden.length === 0
										? null
										: jsx(
												"p",
												{
													className: "wca-setting-note",
													children: t("settings.overridden", { source: t(sourceKey), layers })
												},
												"overridden"
										  ),
									envNote === "" ? null : jsx("p", { className: "wca-setting-note", children: envNote }, "env"),
									props.error === ""
										? null
										: jsx("p", { className: "wca-setting-error", role: "alert", children: props.error }, "error")
								]
							},
							"side"
						)
					]
				},
				row.key
			);
		}

		/** One template editor: preset selector, textarea, preset actions, placeholders and errors. */
		export function TemplateEditor(props) {
			const t = props.t;
			const template = props.template;
			const draft = props.draft;
			const [creating, setCreating] = react.useState(false);
			const [name, setName] = react.useState("");
			const [nameError, setNameError] = react.useState("");
			const builtin = draft.active === "default";
			const text = templateDraftText(template, draft);
			const limit = Number(template.limit);
			const over = Number.isFinite(limit) && text.length > limit;
			const presets = [{ name: "default", builtin: true }];
			for (const presetName of Object.keys(draft.presets)) presets.push({ name: presetName, builtin: false });
			const required = new Set((Array.isArray(template.required) ? template.required : []).map(String));
			const requiredList = (Array.isArray(template.required) ? template.required : [])
				.map((item) => `{${item}}`)
				.join(", ");
			const create = () => {
				const failure = presetNameError(name, draft.presets, t);
				if (failure !== "") {
					setNameError(failure);
					return;
				}
				props.onCreate(String(name).trim());
				setCreating(false);
				setName("");
				setNameError("");
			};
			return jsxs(
				"div",
				{
					className: "wca-template",
					"data-template": props.id,
					children: [
						jsxs(
							"div",
							{
								className: "wca-template-head",
								children: [
									jsxs(
										"div",
										{
											className: "wca-setting-title",
											children: [
												jsx("h3", { className: "wca-template-title", children: t(`template.${props.id}.title`) }, "title"),
												props.draftChanged
													? jsx(
															"span",
															{
																className: "wca-tag",
																"data-tone": "warning",
																title: t("settings.draftHint"),
																children: t("settings.draftTag")
															},
															"draft"
													  )
													: null
											]
										},
										"title-row"
									),
									jsx("p", { className: "wca-template-desc", children: t(`template.${props.id}.desc`) }, "desc")
								]
							},
							"head"
						),
						jsxs(
							"div",
							{
								className: "wca-template-controls",
								children: [
									jsxs(
										"label",
										{
											className: "wca-field",
											children: [
												jsx("span", { className: "wca-field-label", children: t("settings.template.preset") }, "label"),
												jsx(
													"select",
													{
														className: "wca-select",
														value: draft.active,
														disabled: props.saving,
														onChange: (event) => props.onActive(event.target.value),
														children: presets.map((preset) =>
															jsx(
																"option",
																{
																	value: preset.name,
																	children: preset.builtin
																		? `${preset.name}${t("settings.template.builtinSuffix")}`
																		: preset.name
																},
																preset.name
															)
														)
													},
													"select"
												)
											]
										},
										"preset"
									),
									jsx(
										"button",
										{
											type: "button",
											className: "wca-btn",
											"data-variant": "outline",
											disabled: props.saving,
											onClick: () => {
												setCreating(true);
												setName("");
												setNameError("");
											},
											children: t("settings.template.newFromThis")
										},
										"new"
									),
									jsx(
										"button",
										{
											type: "button",
											className: "wca-btn",
											"data-variant": "outline",
											disabled: props.saving || builtin,
											onClick: props.onDelete,
											children: t("settings.template.delete")
										},
										"delete"
									),
									jsx(
										"button",
										{
											type: "button",
											className: "wca-btn",
											"data-variant": "outline",
											disabled: props.saving || builtin,
											onClick: props.onRevert,
											children: t("settings.template.revert")
										},
										"revert"
									)
								]
							},
							"controls"
						),
						creating
							? jsxs(
									"div",
									{
										className: "wca-template-new",
										children: [
											jsxs(
												"label",
												{
													className: "wca-field",
													children: [
														jsx("span", { className: "wca-field-label", children: t("settings.template.presetName") }, "label"),
														jsx(
															"input",
															{
																className: "wca-input",
																type: "text",
																value: name,
																maxLength: 64,
																spellCheck: false,
																autoComplete: "off",
																disabled: props.saving,
																onChange: (event) => {
																	setName(event.target.value);
																	setNameError("");
																},
																onKeyDown: (event) => {
																	if (event.key === "Enter") {
																		event.preventDefault();
																		create();
																	}
																}
															},
															"input"
														)
													]
												},
												"field"
											),
											jsx(
												"button",
												{
													type: "button",
													className: "wca-btn",
													"data-variant": "primary",
													disabled: props.saving,
													onClick: create,
													children: t("settings.template.create")
												},
												"create"
											),
											jsx(
												"button",
												{
													type: "button",
													className: "wca-btn",
													"data-variant": "outline",
													disabled: props.saving,
													onClick: () => {
														setCreating(false);
														setName("");
														setNameError("");
													},
													children: t("settings.template.cancel")
												},
												"cancel"
											)
										]
									},
									"new-form"
							  )
							: null,
						nameError === ""
							? null
							: jsx("p", { className: "wca-template-error", role: "alert", children: nameError }, "name-error"),
						jsx(
							"textarea",
							{
								className: "wca-textarea",
								rows: 7,
								value: text,
								readOnly: builtin,
								disabled: props.saving,
								spellCheck: false,
								"aria-label": t(`template.${props.id}.title`),
								onChange: (event) => props.onText(event.target.value)
							},
							"text"
						),
						builtin ? jsx("p", { className: "wca-setting-note", children: t("settings.template.readonly") }, "readonly") : null,
						jsxs(
							"div",
							{
								className: "wca-template-meta",
								"data-over": over ? "true" : "false",
								children: [
									jsx(
										"span",
										{ className: "wca-template-count", children: t("settings.template.count", { count: text.length, limit }) },
										"count"
									),
									jsx("span", { children: t("settings.template.requiredLegend", { required: requiredList }) }, "required")
								]
							},
							"meta"
						),
						jsxs(
							"div",
							{
								className: "wca-template-placeholders",
								children: [
									jsx("span", { className: "wca-field-label", children: t("settings.template.placeholders") }, "label"),
									jsx(
										"span",
										{
											className: "wca-placeholders",
											children: (Array.isArray(template.placeholders) ? template.placeholders : []).map((item) =>
												jsx(
													"code",
													{
														className: "wca-placeholder",
														"data-required": required.has(String(item)) ? "true" : "false",
														children: `{${item}}`
													},
													String(item)
												)
											)
										},
										"tokens"
									)
								]
							},
							"placeholders"
						),
						props.error === ""
							? null
							: jsx("p", { className: "wca-template-error", role: "alert", children: props.error }, "error")
					]
				},
				props.id
			);
		}

