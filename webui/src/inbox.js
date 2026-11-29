import { REVIEW_URL } from './boot.js'
import { ChevronIcon } from './icons.js'
import { Markdown, safeWebHref } from './markdown.js'
import { clearsArrival, formatTime, letterTimeOf } from './state.js'
		/**
		* Normalize one review kind for display. Old records used `question`/`fix`; both mean
		* "this PR has a problem". The disk record is never rewritten — only the view normalizes.
		* @param review - stored review entry.
		* @returns `"approve"` or `"issue"`.
		*/
		export function reviewKindOf(review) {
			return String(review?.kind ?? "").trim().toLowerCase() === "approve" ? "approve" : "issue";
		}

		/**
		* Derive an item's review status from its latest review entry; there is no stored status
		* field, so the log stays the single source of truth. GitHub's merge state is deliberately
		* NOT consulted: merging is not reviewing, so a merged PR with no review is still pending.
		* @param item - inbox item.
		* @returns `"pending"`, `"approved"` or `"issue"`.
		*/
		export function statusOf(item) {
			const reviews = Array.isArray(item?.review) ? item.review : [];
			if (reviews.length === 0) return "pending";
			return reviewKindOf(reviews[reviews.length - 1]) === "approve" ? "approved" : "issue";
		}

		/**
		* Normalize the item's GitHub state for the separate PR-state chip (open / merged / closed).
		* This is display context only; it never feeds statusOf().
		* @param item - inbox item.
		* @returns the lower-case state, or "" when the item carries none.
		*/
		export function stateOf(item) {
			return String(item?.state ?? "").trim().toLowerCase();
		}

		/** Map a derived status to a Tag tone. */
		export function statusTone(status) {
			switch (status) {
				case "approved":
					return "success";
				case "issue":
					return "danger";
				default:
					return "pending";
			}
		}

		/** The derived status pill. The status change wipes its fill in; the label never moves. */
		export function StatusBadge(props) {
			return jsx(
				"span",
				{
					className: "wca-status-pill",
					"data-tone": statusTone(props.status),
					"data-wipe": props.wipe === true ? "true" : "false",
					children: jsx("span", { children: props.t(`status.${props.status}`) }, "label")
				},
				"status"
			);
		}

		/** Map an item's GitHub state to a neutral Tag tone (context only, not review status). */
		export function stateTone(state) {
			switch (String(state ?? "").toUpperCase()) {
				case "OPEN":
					return "info";
				case "MERGED":
					return "success";
				case "CLOSED":
					return "danger";
				default:
					return "neutral";
			}
		}

		/** The localized label of one PR state, falling back to the raw state. */
		export function stateLabel(t, state) {
			if (state === "") return "";
			const key = `state.${state.toLowerCase()}`;
			const label = t(key);
			return label === key ? state : label;
		}

		/** Render one review entry (kind badge, time, and the issue text when present). */
		export function ReviewRow(props) {
			const review = props.review;
			const kind = reviewKindOf(review);
			const text = String(review?.text ?? "");
			return jsxs(
				"div",
				{
					className: "wca-review",
					children: [
						jsxs(
							"div",
							{
								className: "wca-review-head",
								children: [
									jsx(
										"span",
										{
											className: "wca-tag",
											"data-tone": kind === "approve" ? "success" : "danger",
											children: props.t(kind === "approve" ? "status.approved" : "status.issue")
										},
										"kind"
									),
									jsx("span", { className: "wca-review-time", children: formatTime(review?.at) }, "time")
								]
							},
							"head"
						),
						text === "" ? null : jsx("p", { className: "wca-review-text", children: text }, "text")
					]
				},
				String(review?.at ?? "") + kind
			);
		}

		/** The letter type of an item; legacy records without `kind` are PRs. */
		export function kindOfItem(item) {
			return item?.kind === "spv_message" ? "spv_message" : "pr";
		}

		/**
		* The elemental letter glyph: a branch for a PR, a quoted dot for an SPV decision. Inline SVG and
		* currentColor only, so it inherits the token colour in both themes.
		*/
		export function KindGlyph(props) {
			const pr = props.kind !== "spv_message";
			return jsx(
				"span",
				{
					className: "wca-letter-glyph",
					"aria-hidden": "true",
					children: jsx(
						"svg",
						{
							width: 12,
							height: 12,
							viewBox: "0 0 12 12",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.4,
							strokeLinecap: "round",
							strokeLinejoin: "round",
							children: pr
								? [
									jsx("circle", { cx: 3, cy: 3, r: 1.4 }, "a"),
									jsx("circle", { cx: 3, cy: 9, r: 1.4 }, "b"),
									jsx("circle", { cx: 9, cy: 3, r: 1.4 }, "c"),
									jsx("path", { d: "M3 4.4v4.2M9 4.4v1.2c0 1.4-1.2 2.4-2.6 2.4H4.4" }, "path")
								]
								: [
									jsx("path", { d: "M2.5 3.2h7v5.2H6.2L4 10.2v-1.8H2.5z" }, "bubble"),
									jsx("circle", { cx: 4.6, cy: 5.8, r: .6, fill: "currentColor", stroke: "none" }, "dot-a"),
									jsx("circle", { cx: 7.4, cy: 5.8, r: .6, fill: "currentColor", stroke: "none" }, "dot-b")
								]
						},
						"glyph"
					)
				},
				"glyph"
			);
		}

		/**
		* The two review actions. The half-written comment lives in the inbox's draft map (keyed by item
		* id), not in this component, so switching a filter or another section cannot discard it. "Approve"
		* opens an optional comment box recorded only; "Flag issue" requires a comment.
		*/
		export function ReviewForm(props) {
			const t = props.t;
			const kind = props.kind;
			const draft = props.draft;
			const mode = draft === undefined ? null : draft.mode;
			const text = draft === undefined ? "" : draft.text;
			const [busy, setBusy] = react.useState(false);
			const [error, setError] = react.useState("");
			const mounted = react.useRef(true);
			const textarea = react.useRef(null);
			react.useEffect(() => {
				mounted.current = true;
				return () => {
					mounted.current = false;
				};
			}, []);
			react.useEffect(() => {
				if (mode !== null && textarea.current !== null) textarea.current.focus();
			}, [mode]);
			const openMode = (next) => {
				if (mode === next) return;
				setError("");
				props.onDraft(next, "");
			};
			const submit = async (reviewKind) => {
				const value = text.trim();
				if (reviewKind === "issue" && value === "") {
					setError(t("form.issueEmpty"));
					if (textarea.current !== null) textarea.current.focus();
					return;
				}
				setBusy(true);
				setError("");
				try {
					const response = await fetch(REVIEW_URL, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ id: props.item.id, kind: reviewKind, text: value })
					});
					const payload = await response.json().catch(() => ({}));
					if (!response.ok || payload.ok !== true) {
						throw new Error(payload?.message ?? `HTTP ${response.status}`);
					}
					props.onSubmitted(reviewKind);
					if (!mounted.current) return;
				} catch (failure) {
					if (!mounted.current) return;
					setError(t("form.failed", { message: failure instanceof Error ? failure.message : String(failure) }));
				} finally {
					if (mounted.current) setBusy(false);
				}
			};
			const hint =
				mode === "approve"
					? t("form.passHint")
					: mode === "issue"
						? t(`form.issueHint.${kind}`)
						: "";
			const placeholder =
				mode === "approve"
					? t("form.passPlaceholder")
					: mode === "issue"
						? t(`form.issuePlaceholder.${kind}`)
						: "";
			return jsxs(
				"div",
				{
					className: "wca-form",
					children: [
						jsxs(
							"div",
							{
								className: "wca-actions",
								children: [
									jsx(
										"button",
										{
											type: "button",
											className: "wca-btn",
											"data-variant": "outline",
											disabled: busy || props.status === "approved",
											"aria-expanded": mode === "approve",
											onClick: () => openMode("approve"),
											children: t("form.pass")
										},
										"approve"
									),
									jsx(
										"button",
										{
											type: "button",
											className: "wca-btn",
											"data-variant": "primary",
											disabled: busy,
											"aria-expanded": mode === "issue",
											onClick: () => openMode("issue"),
											children: t("form.issue")
										},
										"issue"
									)
								]
							},
							"actions"
						),
						mode === null
							? null
							: jsxs(
									"div",
									{
										className: "wca-issue-box",
										children: [
											jsx("p", { className: "wca-hint", children: hint }, "hint"),
											jsx("textarea", {
												ref: textarea,
												className: "wca-comment",
												rows: 3,
												placeholder,
												"aria-label": hint === "" ? placeholder : hint,
												value: text,
												disabled: busy,
												onChange: (event) => {
													props.onDraft(mode, event.target.value);
													if (error !== "") setError("");
												}
											}),
											jsxs(
												"div",
												{
													className: "wca-actions",
													children: [
														jsx(
															"button",
															{
																type: "button",
																className: "wca-btn",
																"data-variant": "primary",
																disabled: busy,
																onClick: () => submit(mode),
																children: busy
																	? t("form.inflight")
																	: mode === "approve"
																		? t("form.approveSubmit")
																		: t("form.submit")
															},
															"submit"
														),
														jsx(
															"button",
															{
																type: "button",
																className: "wca-btn",
																"data-variant": "outline",
																disabled: busy,
																onClick: () => {
																	props.onDraft(null, "");
																	setError("");
																},
																children: t("form.cancel")
															},
															"cancel"
														)
													]
												},
												"box-actions"
											)
										]
									},
									"box"
							  ),
						jsx("p", { className: "wca-form-error", role: "alert", children: error }, "error")
					]
				},
				"form"
			);
		}

		/**
		* The collapsed-by-default body disclosure. The body stays mounted so the height and opacity can be
		* transitioned in 240ms (the content fades in 40ms behind the container) instead of snapping open.
		*/
		export function BodyDisclosure(props) {
			const t = props.t;
			const [open, setOpen] = react.useState(false);
			const hasBody = typeof props.text === "string" && props.text.trim() !== "";
			const labelKey = props.labelKey ?? "card.body";
			const emptyKey = props.emptyKey ?? "card.bodyEmpty";
			return jsxs(
				"div",
				{
					className: "wca-disclosure",
					children: [
						jsxs(
							"button",
							{
								type: "button",
								className: "wca-disclosure-toggle",
								"aria-expanded": open,
								onClick: () => setOpen((value) => !value),
								children: [jsx(ChevronIcon, { open }, "chevron"), jsx("span", { children: t(labelKey) }, "label")]
							},
							"toggle"
						),
						jsx(
							"div",
							{
								className: "wca-disclosure-body",
								"data-open": open ? "true" : "false",
								"aria-hidden": open ? "false" : "true",
								children: jsx(
									"div",
									{
										className: "wca-disclosure-inner",
										children: jsx(Markdown, { text: hasBody ? props.text : t(emptyKey) })
									},
									"inner"
								)
							},
							"body"
						)
					]
				},
				"disclosure"
			);
		}

		/**
		* One letter card: the elemental letter (status spine, one inset seam), a two-column-ish header,
		* the body disclosures, and the review actions pinned to the card's bottom edge. PRs and
		* `spv_message` differ only by radius, inset, spine width, glyph and tint family.
		*/
		export function InboxItem(props) {
			const item = props.item;
			const t = props.t;
			const kind = kindOfItem(item);
			const isMessage = kind === "spv_message";
			const reviews = Array.isArray(item.review) ? item.review : [];
			const status = statusOf(item);
			const prState = isMessage ? "" : stateOf(item);
			const href = isMessage ? undefined : safeWebHref(item.url);
			const additions = Number.isFinite(Number(item.additions)) ? Number(item.additions) : 0;
			const deletions = Number.isFinite(Number(item.deletions)) ? Number(item.deletions) : 0;
			const files = Number.isFinite(Number(item.changedFiles)) ? Number(item.changedFiles) : 0;
			const draft = props.draft;
			const stamp = letterTimeOf(item);
			const stampLabel = stamp.label === "" ? t("day.unknown") : stamp.label;
			// The entry animation runs once per mounted card. Clearing the marker when its own
			// animation ends keeps a later settle/wipe re-render from replaying the arrival. A
			// timer covers minimal and reduced-motion, where no animation event ever fires.
			const [arriving, setArriving] = react.useState(true);
			react.useEffect(() => {
				if (!arriving) return undefined;
				const timer = setTimeout(() => setArriving(false), 900);
				return () => clearTimeout(timer);
			}, [arriving]);
			const [wipe, setWipe] = react.useState(false);
			const [settling, setSettling] = react.useState(false);
			const lastStatus = react.useRef(status);
			react.useEffect(() => {
				if (lastStatus.current === status) return;
				lastStatus.current = status;
				setWipe(true);
				setSettling(status === "approved");
				const timer = setTimeout(() => {
					setWipe(false);
					setSettling(false);
				}, 280);
				return () => clearTimeout(timer);
			}, [status]);
			const origin = isMessage
				? jsx(
						"span",
						{ className: "wca-repo", children: t("card.thread", { thread: String(item.thread || "main") }) },
						"thread"
				  )
				: jsxs(
						"span",
						{
							className: "wca-repo",
							children: [jsx("strong", { children: String(item.repo ?? "") }), ` #${String(item.pr ?? "")}`]
						},
						"repo"
				  );
			return jsxs(
				"article",
				{
					className: "wca-letter",
					"data-kind": kind,
					"data-status": status,
					"data-draft": draft === undefined ? "false" : "true",
					"data-new": props.isNew === true ? "true" : undefined,
					"data-arriving": arriving ? "true" : undefined,
					"data-settling": settling ? "true" : undefined,
					onAnimationEnd: (event) => {
						if (clearsArrival(event)) setArriving(false);
					},
					style: { "--wca-new-index": String(props.arrivalIndex ?? 0) },
					children: [
						jsxs(
							"div",
							{
								className: "wca-letter-head",
								children: [
									jsxs(
										"div",
										{
											className: "wca-letter-origin",
											children: [
												jsx(KindGlyph, { kind }, "glyph"),
												jsx(
													"span",
													{ className: "wca-kind", children: t(isMessage ? "kind.spv_message" : "kind.pr") },
													"kind"
												),
												origin,
												prState === ""
													? null
													: jsx(
															"span",
															{
																className: "wca-tag wca-state-tag",
																"data-tone": stateTone(prState),
																children: stateLabel(t, prState)
															},
															"pr-state"
														  ),
												draft === undefined
													? null
													: jsx(
															"span",
															{
																className: "wca-tag",
																"data-tone": "warning",
																title: t("inbox.draftHint"),
																children: t("inbox.draftTag")
															},
															"draft"
													  )
											]
										},
										"origin"
									),
									jsx(StatusBadge, { status, wipe, t }, "status")
								]
							},
							"head"
						),
						jsx("h3", { className: "wca-letter-title", children: String(item.title ?? "") || t("card.untitled") }, "title"),
						jsxs(
							"p",
							{
								className: "wca-meta",
								children: [
									isMessage
										? null
										: jsxs(
												"span",
												{
													className: "wca-meta-diff",
													children: [
														jsx("span", { className: "wca-diff wca-added", children: `+${additions}` }, "add"),
														" ",
														jsx("span", { className: "wca-diff wca-removed", children: `−${deletions}` }, "del"),
														" ",
														jsx("span", { children: t("card.files", { count: files }) }, "files")
													]
												},
												"diff"
										  ),
									jsx(
										"time",
										{
											className: "wca-letter-time",
											dateTime: stamp.datetime,
											title: stamp.title === "" ? stampLabel : stamp.title,
											children: stampLabel
										},
										"time"
									)
								]
							},
							"meta"
						),
						jsxs(
							"div",
							{
								className: "wca-letter-body",
								children: [
									jsx(
										BodyDisclosure,
										{
											text: item.body,
											t,
											labelKey: isMessage ? "card.letter" : "card.body",
											emptyKey: isMessage ? "card.letterEmpty" : "card.bodyEmpty"
										},
										"body"
									),
									reviews.length === 0
										? null
										: jsxs(
												"div",
												{
													className: "wca-reviews",
													children: [
														jsx(
															"div",
															{ className: "wca-reviews-title", children: t("card.reviews", { count: reviews.length }) },
															"title"
														),
														reviews.map((review, index) => jsx(ReviewRow, { review, t }, `review-${index}`))
													]
												},
												"reviews"
											  )
								]
							},
							"body-wrap"
						),
						jsxs(
							"div",
							{
								className: "wca-letter-foot",
								children: [
									jsx(
										ReviewForm,
										{
											item,
											t,
											kind,
											status,
											draft,
											onDraft: props.onDraft,
											onSubmitted: props.onSubmitted
										},
										"form"
									),
									href === undefined
										? null
										: jsx(
												"a",
												{
													className: "wca-open",
													href,
													target: "_blank",
													rel: "noopener noreferrer",
													children: t("card.open")
												},
												"open"
											  )
								]
							},
							"foot"
						)
					]
				},
				String(item.id ?? item.pr ?? "")
			);
		}

		/** The four inbox filters; the default view is pending. */
		export const FILTERS = [
			{ id: "all", labelKey: "filter.all" },
			{ id: "pending", labelKey: "filter.pending" },
			{ id: "issue", labelKey: "filter.issue" },
			{ id: "approved", labelKey: "filter.approved" }
		];

		/** ISO start/end of one `<input type="date">` value, in the operator's local time. */
		export function dayStartIso(value) {
			const date = new Date(`${String(value)}T00:00:00`);
			return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
		}
		export function dayEndIso(value) {
			const date = new Date(`${String(value)}T23:59:59.999`);
			return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
		}

		/**
		* The items query for the current filter state. Built on every load (not memoized) so
		* "last 24 hours" / "last 7 days" slide when the operator presses Refresh instead of
		* freezing the window at the moment the option was selected.
		*/
		export function itemsQuery(filters) {
			const params = new URLSearchParams();
			if (filters.kind !== "all") params.set("kind", filters.kind);
			if (filters.repo !== "all") params.set("repo", filters.repo);
			if (filters.time === "day" || filters.time === "week") {
				const hours = filters.time === "day" ? 24 : 24 * 7;
				params.set("since", new Date(Date.now() - hours * 60 * 60 * 1000).toISOString());
			} else if (filters.time === "custom") {
				const from = filters.since === "" ? undefined : dayStartIso(filters.since);
				const to = filters.until === "" ? undefined : dayEndIso(filters.until);
				if (from !== undefined) params.set("since", from);
				if (to !== undefined) params.set("until", to);
			}
			const encoded = params.toString();
			return encoded === "" ? "" : `?${encoded}`;
		}

		/** Local calendar day of an item, stable across a timezone change during the session. */
		export function dayKeyOf(item) {
			const value = item?.at ?? item?.createdAt ?? item?.updatedAt;
			const date = new Date(String(value ?? ""));
			if (Number.isNaN(date.getTime())) return "unknown";
			const pad = (number) => String(number).padStart(2, "0");
			return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
		}

		/** The uppercase date label of one day group; the CSS uppercases it. */
		export function dayLabelOf(key, t) {
			if (key === "unknown") return t("day.unknown");
			const date = new Date(`${key}T00:00:00`);
			if (Number.isNaN(date.getTime())) return key;
			return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
		}

		/** Group the visible letters by local day, keeping the server's newest-first order. */
		export function groupByDay(items) {
			const groups = [];
			const index = new Map();
			for (const item of items) {
				const key = dayKeyOf(item);
				let group = index.get(key);
				if (group === undefined) {
					group = { key, items: [] };
					index.set(key, group);
					groups.push(group);
				}
				group.items.push(item);
			}
			return groups;
		}

