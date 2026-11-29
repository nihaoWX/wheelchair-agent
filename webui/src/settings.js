import { SETTINGS_URL } from './boot.js'
import { SETTINGS_DRAFT_KEY, browserStorage, restoreSettingsDrafts, settingsDraftMemory, sourceSummary, styleOf } from './state.js'
import { SETTINGS_GROUPS, fieldOfMessage, settingDraft, settingDraftChanged, stagedChanges, templateDraftChanged, templateDraftText, templateDraftsOf, valueDraftsOf } from './settings-model.js'
import { SettingRow, TemplateEditor } from './settings-form.js'
		/** The Settings feature panel: loads the snapshot, edits it locally, saves one PUT at a time. */
		export function SettingsSection(props) {
			const t = props.t;
			const feature = props.feature;
			const focusGroup = typeof props.focusGroup === "string" ? props.focusGroup : null;
			const [snapshot, setSnapshot] = react.useState(null);
			const [drafts, setDrafts] = react.useState({});
			const [templateDrafts, setTemplateDrafts] = react.useState({});
			const [resets, setResets] = react.useState(() => new Set());
			const [fieldErrors, setFieldErrors] = react.useState({});
			const [pageError, setPageError] = react.useState("");
			const [loading, setLoading] = react.useState(true);
			const [saving, setSaving] = react.useState(false);
			const [conflict, setConflict] = react.useState(null);
			const [savedRevision, setSavedRevision] = react.useState(null);
			const alive = react.useRef(true);
			const requestId = react.useRef(0);
			const focusApplied = react.useRef(false);
			const storage = react.useRef(null);
			if (storage.current === null) storage.current = browserStorage();
			const draftsRef = react.useRef(drafts);
			draftsRef.current = drafts;

			/** The settings form survives a section switch in localStorage, scoped to its revision. */
			const readEnvelope = () => {
				let raw = null;
				try {
					raw = storage.current === null ? settingsDraftMemory : storage.current.getItem(SETTINGS_DRAFT_KEY);
				} catch {
					raw = settingsDraftMemory;
				}
				try {
					return typeof raw === "string" && raw !== "" ? JSON.parse(raw) : null;
				} catch {
					return null;
				}
			};
			const writeEnvelope = (envelope) => {
				const text = JSON.stringify(envelope);
				settingsDraftMemory = text;
				try {
					if (storage.current !== null) storage.current.setItem(SETTINGS_DRAFT_KEY, text);
				} catch {
					/* storage unavailable: the in-memory copy still survives section switches */
				}
			};

			const applyStyle = (value) => {
				if (typeof props.onStyleChange === "function") props.onStyleChange(String(value));
			};
			const adopt = react.useCallback(
				(payload, restore, keepDrafts = false) => {
					setSnapshot(payload);
					if (restore === true) {
						const stored = readEnvelope();
						const restored = restoreSettingsDrafts(payload, stored);
						setDrafts({ ...valueDraftsOf(payload), ...restored.valueDrafts });
						setTemplateDrafts({ ...templateDraftsOf(payload), ...restored.templateDrafts });
						setResets(restored.resets);
						applyStyle(restored.valueDrafts["webui.style"] ?? styleOf(payload));
					} else if (keepDrafts === true) {
						// A 409 says the server moved on, not that the operator's work is disposable. Rebase the
						// in-memory drafts onto the fresh snapshot so Reload keeps them, then filter out keys /
						// templates the other writer deleted.
						const rows = new Set((Array.isArray(payload.rows) ? payload.rows : []).map((row) => String(row.key)));
						const templates = new Set(Object.keys(payload.templates ?? {}));
						setDrafts((previous) => {
							const next = { ...valueDraftsOf(payload) };
							for (const [key, value] of Object.entries(previous)) if (rows.has(key)) next[key] = value;
							return next;
						});
						setTemplateDrafts((previous) => {
							const next = { ...templateDraftsOf(payload) };
							for (const [id, draft] of Object.entries(previous)) if (templates.has(id)) next[id] = draft;
							return next;
						});
						setResets((previous) => new Set([...previous].filter((key) => rows.has(key))));
						applyStyle(draftsRef.current["webui.style"] ?? styleOf(payload));
					} else {
						setDrafts(valueDraftsOf(payload));
						setTemplateDrafts(templateDraftsOf(payload));
						setResets(new Set());
						settingsDraftMemory = null;
						try {
							if (storage.current !== null) storage.current.removeItem(SETTINGS_DRAFT_KEY);
						} catch {
							/* nothing to clear */
						}
						applyStyle(styleOf(payload));
					}
					setFieldErrors({});
					setPageError("");
					setConflict(null);
					setSavedRevision(null);
				},
				// reads the current drafts through refs; including them here would re-run the mount load
				[props.onStyleChange]
			);

			const load = react.useCallback(
				(restore = false, keepDrafts = false) => {
					const current = ++requestId.current;
					setLoading(true);
					return (async () => {
						try {
							const response = await fetch(SETTINGS_URL, {
								headers: { accept: "application/json" },
								cache: "no-store"
							});
							const payload = await response.json().catch(() => ({}));
							if (!alive.current || current !== requestId.current) return;
							if (!response.ok) throw new Error(payload?.message ?? `HTTP ${response.status}`);
							adopt(payload, restore, keepDrafts);
						} catch (failure) {
							if (!alive.current || current !== requestId.current) return;
							setPageError(
								t("settings.loadFailed", {
									message: failure instanceof Error ? failure.message : String(failure)
								})
							);
						} finally {
							if (alive.current && current === requestId.current) setLoading(false);
						}
					})();
				},
				[adopt, t]
			);

			react.useEffect(() => {
				alive.current = true;
				load(true);
				return () => {
					alive.current = false;
				};
			}, [load]);

			// A hook's "open the templates group" button lands here with the group id. The panel remounts
			// on a section switch, so scrolling once after that mount is enough.
			react.useEffect(() => {
				if (focusGroup === null || snapshot === null || focusApplied.current || typeof document === "undefined") return;
				const node = document.getElementById(`wca-settings-group-${focusGroup}`);
				if (node === null) return;
				focusApplied.current = true;
				node.scrollIntoView({ block: "start", behavior: "auto" });
			}, [focusGroup, snapshot]);

			// Persist after every edit; a successful save or an explicit Reload clears it in adopt().
			react.useEffect(() => {
				if (snapshot === null) return;
				writeEnvelope({
					revision: snapshot.revision,
					valueDrafts: drafts,
					templateDrafts,
					resets: [...resets]
				});
			}, [snapshot, drafts, templateDrafts, resets]);

			const staged = react.useMemo(
				() => stagedChanges(snapshot, drafts, templateDrafts, resets, t),
				[snapshot, drafts, templateDrafts, resets, t]
			);
			const changeCount =
				Object.keys(staged.values).length + Object.keys(staged.templates).length + staged.reset.length;
			const errorCount = Object.keys(staged.valueErrors).length + Object.keys(staged.templateErrors).length;
			const dirty = changeCount > 0 || errorCount > 0;

			const clearError = (key) =>
				setFieldErrors((previous) => {
					if (previous[key] === undefined) return previous;
					const next = { ...previous };
					delete next[key];
					return next;
				});
			const setValue = (key, value) => {
				setDrafts((previous) => ({ ...previous, [key]: value }));
				setResets((previous) => {
					if (!previous.has(key)) return previous;
					const next = new Set(previous);
					next.delete(key);
					return next;
				});
				// The style is a preview: the panel changes immediately, and Save makes it stick.
				if (key === "webui.style" && typeof props.onStyleChange === "function") props.onStyleChange(value);
				clearError(key);
			};
			const stageReset = (row) => {
				setResets((previous) => new Set(previous).add(String(row.key)));
				setDrafts((previous) => ({ ...previous, [String(row.key)]: settingDraft(row.default) }));
				if (row.key === "webui.style" && typeof props.onStyleChange === "function") {
					props.onStyleChange(settingDraft(row.default));
				}
				clearError(String(row.key));
			};
			const setActive = (id, active) => {
				clearError(id);
				setTemplateDrafts((previous) => ({ ...previous, [id]: { ...previous[id], active } }));
			};
			const setText = (id, text) => {
				clearError(id);
				setTemplateDrafts((previous) => {
					const draft = previous[id];
					if (draft === undefined || draft.active === "default") return previous;
					return { ...previous, [id]: { ...draft, presets: { ...draft.presets, [draft.active]: text } } };
				});
			};
			const createPreset = (id, name) => {
				clearError(id);
				setTemplateDrafts((previous) => {
					const draft = previous[id];
					if (draft === undefined) return previous;
					const text = templateDraftText(snapshot?.templates?.[id], draft);
					return { ...previous, [id]: { active: name, presets: { ...draft.presets, [name]: text } } };
				});
			};
			const deletePreset = (id) => {
				clearError(id);
				setTemplateDrafts((previous) => {
					const draft = previous[id];
					if (draft === undefined || draft.active === "default") return previous;
					const presets = { ...draft.presets };
					delete presets[draft.active];
					return { ...previous, [id]: { active: "default", presets } };
				});
			};
			const revertPreset = (id) => setActive(id, "default");

			const save = async () => {
				if (snapshot === null || saving || conflict !== null) return;
				const next = stagedChanges(snapshot, drafts, templateDrafts, resets, t);
				if (Object.keys(next.valueErrors).length > 0 || Object.keys(next.templateErrors).length > 0) {
					setFieldErrors({ ...next.valueErrors, ...next.templateErrors });
					setPageError(t("settings.fixErrors"));
					return;
				}
				if (
					Object.keys(next.values).length === 0 &&
					Object.keys(next.templates).length === 0 &&
					next.reset.length === 0
				) {
					setPageError("");
					return;
				}
				const body = { revision: snapshot.revision };
				if (Object.keys(next.values).length > 0) body.values = next.values;
				if (Object.keys(next.templates).length > 0) body.templates = next.templates;
				if (next.reset.length > 0) body.reset = { values: next.reset };
				setSaving(true);
				setPageError("");
				try {
					const response = await fetch(SETTINGS_URL, {
						method: "PUT",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body)
					});
					const payload = await response.json().catch(() => ({}));
					if (!alive.current) return;
					if (response.status === 409) {
						const revision = Number(payload?.revision);
						const current = Number.isFinite(revision) ? revision : "?";
						setConflict({ revision: Number.isFinite(revision) ? revision : null, message: String(payload?.message ?? "") });
						setPageError(t("settings.conflict", { revision: current }));
						return;
					}
					if (!response.ok) {
						const message = String(payload?.message ?? `HTTP ${response.status}`);
						const field = fieldOfMessage(message);
						if (field !== "") setFieldErrors({ [field]: message });
						setPageError(t("settings.saveFailed", { message }));
						return;
					}
					adopt(payload, false);
					const revision = Number(payload?.revision);
					setSavedRevision(Number.isFinite(revision) ? revision : null);
				} catch (failure) {
					if (!alive.current) return;
					setPageError(
						t("settings.saveFailed", {
							message: failure instanceof Error ? failure.message : String(failure)
						})
					);
				} finally {
					if (alive.current) setSaving(false);
				}
			};

			const rowByKey = new Map();
			for (const row of Array.isArray(snapshot?.rows) ? snapshot.rows : []) rowByKey.set(String(row.key), row);
			const covered = new Set();
			for (const group of SETTINGS_GROUPS) for (const key of group.keys ?? []) covered.add(key);
			const extraRows = (Array.isArray(snapshot?.rows) ? snapshot.rows : []).filter(
				(row) => !covered.has(String(row.key))
			);
			const groups =
				extraRows.length === 0
					? SETTINGS_GROUPS
					: [
							...SETTINGS_GROUPS,
							{ id: "other", titleKey: "settings.group.other", keys: extraRows.map((row) => String(row.key)) }
						];

			const renderRow = (key) => {
				const row = rowByKey.get(key);
				if (row === undefined) return null;
				return jsx(
					SettingRow,
					{
						row,
						t,
						draft: drafts[key] ?? settingDraft(row.value),
						draftChanged:
							resets.has(key) ||
							(drafts[key] !== undefined && settingDraftChanged(row, drafts[key])),
						pendingReset: resets.has(key),
						error: String(fieldErrors[key] ?? staged.valueErrors[key] ?? ""),
						saving,
						onChange: (value) => setValue(key, value),
						onReset: () => stageReset(row)
					},
					key
				);
			};

			const banners = [];
			const fileWarning =
				snapshot === null || snapshot.warning === undefined || snapshot.warning === null
					? ""
					: String(snapshot.warning);
			// A missing file is no longer a banner: install/first run ships one. A corrupt or manually
			// edited file still raises its warning, because the values below are fallbacks, not saved ones.
			if (snapshot !== null && fileWarning !== "") {
				banners.push(
					jsx(
						"p",
						{
							className: "wca-settings-banner",
							"data-tone": "warning",
							children: jsx("span", { className: "wca-settings-banner-text", children: t("settings.fileWarning", { warning: fileWarning }) }, "text")
						},
						"file"
					)
				);
			}
			if (pageError !== "") {
				banners.push(
					jsxs(
						"div",
						{
							className: "wca-settings-banner",
							"data-tone": "error",
							role: "alert",
							children: [
								jsx("p", { className: "wca-settings-banner-text", children: pageError }, "text"),
								conflict === null && snapshot !== null
									? null
									: jsx(
											"button",
											{
												type: "button",
												className: "wca-btn",
												"data-variant": "outline",
												disabled: saving,
												onClick: () => load(false, conflict !== null),
												children: t("settings.reload")
											},
											"reload"
										)
							]
						},
						"page"
					)
				);
			}

			const counts = sourceSummary(snapshot);
			const summaryParts = [];
			if (counts.file > 0) summaryParts.push(t("settings.sources.file", { count: counts.file }));
			if (counts.config > 0) summaryParts.push(t("settings.sources.config", { count: counts.config }));
			if (counts.env > 0) summaryParts.push(t("settings.sources.env", { count: counts.env }));
			const summary =
				snapshot === null
					? ""
					: summaryParts.length === 0
						? t("settings.sources.allDefault")
						: summaryParts.join(" · ");
			const status =
				snapshot === null
					? loading
						? t("settings.loading")
						: ""
					: dirty
						? errorCount > 0
							? t("settings.fixErrors")
							: t("settings.dirty", { count: changeCount })
						: savedRevision !== null
							? t("settings.saved", { revision: savedRevision })
							: t("settings.unchanged");
			const titleId = `wca-feature-${feature.id}`;
			return jsxs(
				"section",
				{
					className: "wca-feature",
					"aria-labelledby": titleId,
					children: [
						jsxs(
							"header",
							{
								className: "wca-feature-head",
								children: [
									jsxs(
										"div",
										{
											className: "wca-feature-heading",
											children: [
												jsx("h2", { id: titleId, className: "wca-feature-title", children: t(feature.titleKey) }, "title"),
												jsx("p", { className: "wca-feature-desc", children: t(feature.descriptionKey) }, "desc")
											]
										},
										"heading"
									),
									jsxs(
										"div",
										{
											className: "wca-settings-toolbar",
											children: [
												jsx(
													"button",
													{
														type: "button",
														className: "wca-btn",
														"data-variant": "outline",
														disabled: saving,
														onClick: () => load(false),
														children: t("settings.reload")
													},
													"reload"
												),
												jsx(
													"button",
													{
														type: "button",
														className: "wca-btn",
														"data-variant": "primary",
														disabled: saving || snapshot === null || conflict !== null || !dirty,
														onClick: () => save(),
														children: saving ? t("settings.saving") : t("settings.save")
													},
													"save"
												)
											]
										},
										"toolbar"
									)
								]
							},
							"head"
						),
						jsxs(
							"div",
							{
								className: "wca-settings",
								children: [
									banners.length === 0
										? null
										: jsx("div", { className: "wca-settings-banners", children: banners }, "banners"),
									jsx(
										"p",
										{
											className: "wca-settings-status",
											"data-tone":
												errorCount > 0 && !loading
													? "error"
													: savedRevision !== null && !dirty
														? "success"
														: undefined,
											role: errorCount > 0 ? "alert" : undefined,
											children: status
										},
										"status"
									),
									snapshot === null
										? null
										: jsx("p", { className: "wca-settings-summary", children: summary }, "summary"),
									snapshot === null
										? null
										: jsx(
												react.Fragment,
												{
													children: groups.map((group) => {
														const hasContent =
															group.templates === true
																? Object.keys(snapshot.templates ?? {}).length > 0
																: (group.keys ?? []).some((key) => rowByKey.has(key));
														if (!hasContent) return null;
														const content =
															group.templates === true
																? Object.keys(snapshot.templates ?? {}).map((id) =>
																		jsx(
																			TemplateEditor,
																			{
																				id,
																				t,
																				template: snapshot.templates[id],
																				draft: templateDrafts[id] ?? { active: "default", presets: {} },
																		draftChanged: templateDraftChanged(snapshot.templates[id], templateDrafts[id] ?? { active: "default", presets: {} }),
																				saving,
																				error: String(fieldErrors[id] ?? staged.templateErrors[id] ?? ""),
																				onActive: (active) => setActive(id, active),
																				onText: (text) => setText(id, text),
																				onCreate: (name) => createPreset(id, name),
																				onDelete: () => deletePreset(id),
																				onRevert: () => revertPreset(id)
																			},
																			id
																		)
																  )
																: (group.keys ?? []).map((key) => renderRow(key));
														return jsxs(
															"div",
															{
																id: `wca-settings-group-${group.id}`,
																className: "wca-settings-group",
																children: [
																	jsx("h3", { className: "wca-settings-group-title", children: t(group.titleKey) }, "title"),
																	content
																]
															},
															group.id
														);
													})
												},
												"groups"
										  ),
									jsxs(
										"div",
										{
											className: "wca-settings-notes",
											children: [
												jsx("p", { className: "wca-hint", children: t("settings.notes.recovery") }, "recovery"),
												jsx("p", { className: "wca-hint", children: t("settings.notes.scope") }, "scope"),
												jsx("p", { className: "wca-hint", children: t("settings.notes.live") }, "live")
											]
										},
										"notes"
									)
								]
							},
							"body"
						)
					]
				},
				"feature"
			);
		}
		// ------------------------------------------------------------------ hooks
