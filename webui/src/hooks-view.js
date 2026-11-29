import { SETTINGS_URL } from './boot.js'
import { HookEvent, hookLabelError, nextHookLabels } from './hooks.js'

		/** The third feature: a read-only hook view with one revision-checked rename writer. */
		export function HooksSection(props) {
			const t = props.t;
			const feature = props.feature;
			const [snapshot, setSnapshot] = react.useState(null);
			const [loading, setLoading] = react.useState(true);
			const [pageError, setPageError] = react.useState("");
			const [conflict, setConflict] = react.useState(null);
			const [labelDrafts, setLabelDrafts] = react.useState({});
			const [rowErrors, setRowErrors] = react.useState({});
			const [savingId, setSavingId] = react.useState("");
			const [savedRevision, setSavedRevision] = react.useState(null);
			const [openPrompt, setOpenPrompt] = react.useState(null);
			const [copied, setCopied] = react.useState(null);
			const alive = react.useRef(true);
			const requestId = react.useRef(0);
			const hintTimer = react.useRef(null);
			const view = snapshot?.hookView ?? null;

			const load = react.useCallback(() => {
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
						setSnapshot(payload);
						setLabelDrafts({});
						setRowErrors({});
						setConflict(null);
						setSavedRevision(null);
						setPageError("");
					} catch (failure) {
						if (!alive.current || current !== requestId.current) return;
						setPageError(t("hooks.loadFailed", { message: failure instanceof Error ? failure.message : String(failure) }));
					} finally {
						if (alive.current && current === requestId.current) setLoading(false);
					}
				})();
			}, [t]);

			react.useEffect(() => {
				alive.current = true;
				load();
				return () => {
					alive.current = false;
					if (hintTimer.current !== null) clearTimeout(hintTimer.current);
				};
			}, [load]);

			const setLabelDraft = (id, value) => {
				setLabelDrafts(previous => ({ ...previous, [id]: value }));
				setRowErrors(previous => {
					if (previous[id] === undefined) return previous;
					const next = { ...previous };
					delete next[id];
					return next;
				});
			};

			const saveLabel = async (row, draft) => {
				if (snapshot === null || view === null || savingId !== "" || conflict !== null) return;
				const error = hookLabelError(draft, t);
				if (error !== "") {
					setRowErrors(previous => ({ ...previous, [row.id]: error }));
					return;
				}
				const labels = nextHookLabels(view, row, draft);
				setSavingId(row.id);
				setPageError("");
				setRowErrors(previous => {
					const next = { ...previous };
					delete next[row.id];
					return next;
				});
				try {
					const response = await fetch(SETTINGS_URL, {
						method: "PUT",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ revision: snapshot.revision, hooks: { labels } })
					});
					const payload = await response.json().catch(() => ({}));
					if (!alive.current) return;
					if (response.status === 409) {
						const revision = Number(payload?.revision);
						const current = Number.isFinite(revision) ? revision : "?";
						setConflict({ revision: Number.isFinite(revision) ? revision : null });
						setPageError(t("hooks.conflict", { revision: current }));
						return;
					}
					if (!response.ok) {
						const message = String(payload?.message ?? `HTTP ${response.status}`);
						setRowErrors(previous => ({ ...previous, [row.id]: message }));
						setPageError(t("hooks.saveFailed", { message }));
						return;
					}
					setSnapshot(payload);
					setLabelDrafts(previous => {
						const next = { ...previous };
						delete next[row.id];
						return next;
					});
					setConflict(null);
					const revision = Number(payload?.revision);
					setSavedRevision(Number.isFinite(revision) ? revision : null);
				} catch (failure) {
					if (!alive.current) return;
					setPageError(t("hooks.saveFailed", { message: failure instanceof Error ? failure.message : String(failure) }));
				} finally {
					if (alive.current) setSavingId("");
				}
			};

			const copyPrompt = async event => {
				const text = String(event.prompt ?? "");
				let ok = false;
				try {
					if (typeof navigator !== "undefined" && navigator.clipboard?.writeText !== undefined) {
						await navigator.clipboard.writeText(text);
						ok = true;
					}
				} catch {
					ok = false;
				}
				if (!ok && typeof document !== "undefined") {
					try {
						const node = document.createElement("textarea");
						node.value = text;
						node.setAttribute("readonly", "");
						node.style.position = "fixed";
						node.style.opacity = "0";
						document.body.appendChild(node);
						node.select();
						ok = document.execCommand("copy");
						node.remove();
					} catch {
						ok = false;
					}
				}
				setCopied(ok ? event.id : null);
				setPageError(ok ? "" : t("hooks.prompt.copyFailed"));
				if (hintTimer.current !== null) clearTimeout(hintTimer.current);
				if (ok) {
					hintTimer.current = setTimeout(() => {
						if (alive.current) setCopied(null);
					}, 1800);
				}
			};

			const eventCount = view === null ? 0 : view.events.length;
			const rowCount = view === null ? 0 : view.events.reduce((count, event) => count + event.rows.length + event.customRows.length, 0);
			const summary = view === null
				? ""
				: t("hooks.summary", {
						events: eventCount,
						builtin: view.builtin.length,
						custom: view.items.length
					});
			const status =
				pageError !== ""
					? pageError
					: loading
						? t("hooks.loading")
						: savedRevision !== null
							? t("hooks.saved", { revision: savedRevision })
							: "";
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
														disabled: loading || savingId !== "",
														onClick: () => load(),
														children: t("hooks.reload")
													},
													"reload"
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
								className: "wca-feature-body",
								children: [
									jsx(
										"p",
										{
											className: "wca-status",
											"data-tone": pageError !== "" ? "error" : savedRevision !== null ? "success" : undefined,
											role: pageError !== "" ? "alert" : undefined,
											children: status
										},
										"status"
									),
									view === null
										? jsx(
												"p",
												{
													className: "wca-hint",
													children:
														snapshot !== null && typeof snapshot.hookViewError === "string"
															? t("hooks.viewError", { message: snapshot.hookViewError })
															: t("hooks.viewMissing")
												},
												"missing"
											)
										: jsxs(
												"div",
												{
													className: "wca-hooks",
													children: [
														jsxs(
															"div",
															{
																className: "wca-hooks-summary",
																"data-off": view.enabled === false,
																children: [
																	jsx("span", { children: summary }, "summary"),
																	jsx("span", { children: view.enabled === false ? t("hooks.disabled") : t("hooks.enabled") }, "switch"),
																	jsx("span", { children: t("hooks.interval", { seconds: view.intervalSeconds }) }, "interval"),
																	jsx("span", { children: t("hooks.event.rows", { count: rowCount }) }, "rows")
																]
															},
															"summary"
														),
														...view.events.map(event =>
															jsx(
																HookEvent,
																{
																	t,
																	event,
																	view,
																	labelDrafts,
																	rowErrors,
																	savingId,
																	openPrompt,
																	copied,
																	conflict: conflict !== null,
																	onLabelDraft: setLabelDraft,
																	onSaveLabel: saveLabel,
																	onTogglePrompt: id => setOpenPrompt(previous => (previous === id ? null : id)),
																	onCopyPrompt: copyPrompt,
																	onNavigate: id => {
																		if (typeof props.onNavigate === "function") props.onNavigate(id);
																	}
																},
																event.id
															)
														)
													]
												},
												"body"
											)
								]
							},
							"content"
						)
					]
				},
				"feature"
			);
		}
		//#endregion


