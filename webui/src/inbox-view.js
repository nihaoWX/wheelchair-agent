import { ITEMS_URL } from './boot.js'
import { INBOX_DRAFT_KEY, INBOX_REFRESH_MS, browserStorage, createDraftStore, freshItemIndices, itemDraftKey, sanitizeInboxDraft } from './state.js'
import { FILTERS, InboxItem, dayLabelOf, groupByDay, itemsQuery, statusOf } from './inbox.js'
		/**
		* One day's letters. The day is now only structure and an accessible name: there is no date
		* rail, sticky label or sentinel, so the cards start at the same left edge as the settings
		* groups and use the full content width. Every card carries its own timestamp.
		*/
		export function DayGroup(props) {
			return jsxs(
				"section",
				{
					className: "wca-day",
					"data-day": props.day,
					"aria-label": props.label,
					children: jsx(
						"div",
						{
							className: "wca-cards",
							children: props.items.map((item, index) =>
								jsx(
									InboxItem,
									{
										item,
										t: props.t,
										draft: props.drafts[itemDraftKey(item)],
										isNew: props.newIds.get(itemDraftKey(item)) !== undefined,
										arrivalIndex: Math.min((props.startIndex ?? 0) + index, 8),
										onDraft: (mode, text) => props.onDraft(item, mode, text),
										onSubmitted: () => props.onSubmitted(item)
									},
									String(item.id ?? index)
								)
							)
						},
						"cards"
					)
				},
				props.day
			);
		}

		/**
		* The inbox feature panel: feature header and toolbar, the three server-side filters (letter type,
		* repository, time), the derived-status filter, day groups and the letter cards. Review drafts are
		* keyed by item id, persisted to localStorage, restored after switching sections, and cleared only
		* by a successful submit.
		*/
		export function InboxSection(props) {
			const t = props.t;
			const feature = props.feature;
			const [items, setItems] = react.useState(null);
			const [loading, setLoading] = react.useState(true);
			const [error, setError] = react.useState("");
			const [updatedAt, setUpdatedAt] = react.useState(null);
			const [statusFilter, setStatusFilter] = react.useState("pending");
			const [kind, setKind] = react.useState("all");
			const [repo, setRepo] = react.useState("all");
			const [time, setTime] = react.useState("all");
			const [since, setSince] = react.useState("");
			const [until, setUntil] = react.useState("");
			const [repos, setRepos] = react.useState([]);
			const [newIds, setNewIds] = react.useState(() => new Map());
			const store = react.useRef(null);
			if (store.current === null) store.current = createDraftStore(browserStorage(), INBOX_DRAFT_KEY);
			const [drafts, setDrafts] = react.useState(() => {
				const clean = {};
				for (const [id, draft] of Object.entries(store.current.all())) {
					const value = sanitizeInboxDraft(draft);
					if (value !== undefined) clean[id] = value;
				}
				return clean;
			});
			const alive = react.useRef(true);
			const requestId = react.useRef(0);
			const lastIds = react.useRef(null);
			const lastQuery = react.useRef(null);
			const load = react.useCallback((silent = false) => {
				const current = ++requestId.current;
				const query = itemsQuery({ kind, repo, time, since, until });
				if (!silent) setLoading(true);
				return (async () => {
					try {
						const response = await fetch(`${ITEMS_URL}${query}`, {
							headers: { accept: "application/json" },
							cache: "no-store"
						});
						if (!response.ok) throw new Error(`HTTP ${response.status}`);
						const payload = await response.json();
						if (!alive.current || current !== requestId.current) return;
						const list = Array.isArray(payload.items) ? payload.items : [];
						const keys = new Set(list.map((item) => itemDraftKey(item)));
						if (lastQuery.current === query) setNewIds(freshItemIndices(lastIds.current, list));
						else setNewIds(new Map());
						lastQuery.current = query;
						lastIds.current = keys;
						setItems(list);
						setRepos((previous) => {
							const next = new Set(previous);
							for (const item of list) {
								if (typeof item.repo === "string" && item.repo !== "") next.add(item.repo);
							}
							return Array.from(next).sort();
						});
						setUpdatedAt(new Date());
						setError("");
					} catch (failure) {
						if (!alive.current || current !== requestId.current) return;
						setError(t("status.failed", { message: failure instanceof Error ? failure.message : String(failure) }));
					} finally {
						if (alive.current && current === requestId.current) setLoading(false);
					}
				})();
			}, [t, kind, repo, time, since, until]);
			react.useEffect(() => {
				alive.current = true;
				load();
				return () => {
					alive.current = false;
				};
			}, [load]);
			// The host poller writes new letters; this quiet refresh makes them visible without a click.
			// Back-off on a hidden tab keeps a background panel from fetching every minute for nothing.
			react.useEffect(() => {
				const timer = setInterval(() => {
					if (typeof document === "undefined" || document.visibilityState !== "hidden") load(true);
				}, INBOX_REFRESH_MS);
				return () => clearInterval(timer);
			}, [load]);
			const counts = react.useMemo(() => {
				const next = { all: 0, pending: 0, issue: 0, approved: 0 };
				for (const item of items ?? []) {
					next.all += 1;
					next[statusOf(item)] += 1;
				}
				return next;
			}, [items]);
			const visible = react.useMemo(() => {
				const list = items ?? [];
				return statusFilter === "all" ? list : list.filter((item) => statusOf(item) === statusFilter);
			}, [items, statusFilter]);
			const days = react.useMemo(() => {
				let start = 0;
				return groupByDay(visible).map((day) => {
					const startIndex = start;
					start += day.items.length;
					return { ...day, startIndex };
				});
			}, [visible]);
			const setDraft = (item, mode, text) => {
				const id = itemDraftKey(item);
				const next = { ...drafts };
				if (mode === null) {
					delete next[id];
					store.current.clear(id);
				} else {
					next[id] = { mode, text: String(text ?? "") };
					store.current.set(id, next[id]);
				}
				setDrafts(next);
			};
			const submitted = (item) => {
				const id = itemDraftKey(item);
				const next = { ...drafts };
				delete next[id];
				store.current.clear(id);
				setDrafts(next);
				load();
			};
			const status =
				error !== ""
					? error
					: loading || items === null
						? t("status.loading")
						: t("status.loaded", {
								count: items.length,
								time: updatedAt === null ? "" : updatedAt.toLocaleTimeString(undefined, { hour12: false })
							});
			const titleId = `wca-feature-${feature.id}`;
			const hasServerFilter =
				kind !== "all" ||
				repo !== "all" ||
				(time !== "all" && (time !== "custom" || since !== "" || until !== ""));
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
											className: "wca-toolbar",
											children: [
												jsx(
													"div",
													{
														className: "wca-segmented",
														role: "group",
														"aria-label": t("filter.label"),
														children: FILTERS.map((option) =>
															jsx(
																"button",
																{
																	type: "button",
																	className: "wca-segment",
																	"aria-pressed": statusFilter === option.id,
																	onClick: () => setStatusFilter(option.id),
																	children: [
																		t(option.labelKey),
																		jsx("span", { className: "wca-segment-count", children: counts[option.id] }, "count")
																	]
																},
																option.id
																)
														)
													},
													"filters"
												),
												jsx(
													"button",
													{
														type: "button",
														className: "wca-btn",
														"data-variant": "outline",
														disabled: loading,
														onClick: () => load(),
														children: t("refresh")
													},
													"refresh"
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
									jsxs(
										"div",
										{
											className: "wca-filterbar",
											role: "group",
											"aria-label": t("filter.label"),
											children: [
												jsxs(
													"label",
													{
														className: "wca-field",
														children: [
															jsx("span", { className: "wca-field-label", children: t("filter.kind") }, "label"),
															jsxs(
																"select",
																{
																	className: "wca-select",
																	value: kind,
																	onChange: (event) => {
																		const next = event.target.value;
																		setKind(next);
																		if (next === "spv_message") setRepo("all");
																	},
																	children: [
																		jsx("option", { value: "all", children: t("filter.kind.all") }, "all"),
																		jsx("option", { value: "pr", children: t("filter.kind.pr") }, "pr"),
																		jsx("option", { value: "spv_message", children: t("filter.kind.spv_message") }, "spv_message")
																	]
																},
																"kind"
																)
															]
													},
													"kind-field"
												),
												jsxs(
													"label",
													{
														className: "wca-field",
														children: [
															jsx("span", { className: "wca-field-label", children: t("filter.repo") }, "label"),
															jsxs(
																"select",
																{
																	className: "wca-select",
																	value: repo,
																	disabled: kind === "spv_message",
																	onChange: (event) => setRepo(event.target.value),
																	children: [
																		jsx("option", { value: "all", children: t("filter.repo.all") }, "all"),
																		...repos.map((value) =>
																			jsx("option", { value, children: value }, value)
																		)
																	]
																},
																"repo"
																)
															]
													},
													"repo-field"
												),
												jsxs(
													"label",
													{
														className: "wca-field",
														children: [
															jsx("span", { className: "wca-field-label", children: t("filter.time") }, "label"),
															jsxs(
																"select",
																{
																	className: "wca-select",
																	value: time,
																	onChange: (event) => setTime(event.target.value),
																	children: [
																		jsx("option", { value: "all", children: t("filter.time.all") }, "all"),
																		jsx("option", { value: "day", children: t("filter.time.day") }, "day"),
																		jsx("option", { value: "week", children: t("filter.time.week") }, "week"),
																		jsx("option", { value: "custom", children: t("filter.time.custom") }, "custom")
																	]
																},
																"time"
																)
															]
													},
													"time-field"
												),
												time === "custom"
													? jsxs(
															react.Fragment,
															{
																children: [
																	jsxs(
																		"label",
																		{
																			className: "wca-field",
																			children: [
																				jsx("span", { className: "wca-field-label", children: t("filter.time.since") }, "label"),
																				jsx("input", {
																					type: "date",
																					className: "wca-date",
																					value: since,
																					onChange: (event) => setSince(event.target.value)
																				})
																			]
																		},
																		"since"
																	),
																	jsxs(
																		"label",
																		{
																			className: "wca-field",
																			children: [
																				jsx("span", { className: "wca-field-label", children: t("filter.time.until") }, "label"),
																				jsx("input", {
																					type: "date",
																					className: "wca-date",
																					value: until,
																					onChange: (event) => setUntil(event.target.value)
																				})
																			]
																		},
																		"until"
																	)
																	]
																},
																"custom"
															  )
													: null
											]
										},
										"filterbar"
									),
									jsx(
										"p",
										{
											className: "wca-status",
											"data-tone": error !== "" ? "error" : undefined,
											role: error !== "" ? "alert" : undefined,
											children: status
										},
										"status"
									),
									items !== null && items.length === 0 && !hasServerFilter
										? jsx("p", { className: "wca-empty", children: t("inbox.empty") }, "empty")
										: null,
									items !== null && (hasServerFilter || items.length > 0) && visible.length === 0
										? jsx("p", { className: "wca-empty", children: t("filter.empty") }, "filtered-empty")
										: null,
									items !== null && visible.length > 0
										? jsx(
												"div",
												{
													className: "wca-days",
													children: days.map((day) =>
														jsx(
															DayGroup,
															{
																day: day.key,
																label: dayLabelOf(day.key, t),
																items: day.items,
																startIndex: day.startIndex,
																t,
																drafts,
																newIds,
																onDraft: setDraft,
																onSubmitted: submitted
															},
															day.key
														)
												)
												},
												"items"
											  )
										: null
								]
							},
							"body"
						)
					]
				},
				"feature"
			);
		}

		//#region settings
		//
		// The Settings section edits the store that only exists because wheelchair-agent exists. The
		// GET snapshot is the baseline; every control writes a local draft, and one Save sends only the
		// changed values, changed templates and staged resets with the snapshot's revision. The server
		// owns validation and optimistic concurrency (a stale revision is a 409 and nothing is written);
		// the client mirrors the visible constraints for fast feedback and never replaces them.

