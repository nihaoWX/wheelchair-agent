import { PROJECTS_REFRESH_MS, PROJECTS_URL } from './boot.js'
		//#region projects
		//
		// A read-only view over the spv project registry. The host route probes every registered
		// deployment's own panel API concurrently (2s each) and turns a failure into that worker's
		// unavailable reason, so one stopped deployment never stalls this page.

		export function ProjectsSection(props) {
			const t = props.t;
			const feature = props.feature;
			const [payload, setPayload] = react.useState(null);
			const [error, setError] = react.useState("");
			const [loading, setLoading] = react.useState(true);
			const [updatedAt, setUpdatedAt] = react.useState(null);
			react.useEffect(() => {
				let alive = true;
				const load = async (silent) => {
					if (!silent) setLoading(true);
					try {
						const response = await fetch(PROJECTS_URL, {
							headers: { accept: "application/json" },
							cache: "no-store"
						});
						const body = await response.json().catch(() => ({}));
						if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
						if (!alive) return;
						setPayload(body);
						setUpdatedAt(new Date());
						setError("");
					} catch (failure) {
						if (!alive) return;
						setError(t("projects.loadFailed", { message: failure instanceof Error ? failure.message : String(failure) }));
					} finally {
						if (alive) setLoading(false);
					}
				};
				load(false);
				const timer = setInterval(() => {
					if (typeof document === "undefined" || document.visibilityState !== "hidden") load(true);
				}, PROJECTS_REFRESH_MS);
				return () => {
					alive = false;
					clearInterval(timer);
				};
			}, [t]);
			const projects = Array.isArray(payload?.spvProjects) ? payload.spvProjects : [];
			const status =
				error !== ""
					? error
					: loading || payload === null
						? t("projects.loading")
						: t("projects.status", {
								count: projects.length,
								time: updatedAt === null ? "" : updatedAt.toLocaleTimeString(undefined, { hour12: false })
							});
			const titleId = `wca-feature-${feature.id}`;
			return jsxs(
				"section",
				{
					className: "wca-feature",
					"aria-labelledby": titleId,
					children: [
						jsx(
							"header",
							{
								className: "wca-feature-head",
								children: jsxs(
									"div",
									{
										className: "wca-feature-heading",
										children: [
											jsx("h2", { id: titleId, className: "wca-feature-title", children: t(feature.titleKey) }, "title"),
											jsx("p", { className: "wca-feature-desc", children: t(feature.descriptionKey) }, "desc")
										]
									},
									"heading"
								)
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
											"data-tone": error !== "" ? "error" : undefined,
											role: error !== "" ? "alert" : undefined,
											children: status
										},
										"status"
									),
									payload?.spv
										? jsx(
												"p",
												{
													className: "wca-status",
													children:
														payload.spv.surface === "web"
															? [
																	t("projects.spvWeb", { port: payload.spv.port }),
																	" · ",
																	t(payload.spv.running ? "projects.spvRunning" : "projects.spvStopped"),
																	payload.spv.running
																		? " · "
																		: null,
																	payload.spv.running
																		? jsx(
																				"a",
																				{
																					href:
																						payload.spv.url ??
																						`http://127.0.0.1:${payload.spv.port}/`,
																					target: "_blank",
																					rel: "noreferrer",
																					children: t("projects.openFullUi")
																				},
																				"open"
																			)
																		: null
																]
															: t("projects.spvTui")
												},
												"spv"
											)
										: null,
									payload !== null && projects.length === 0
										? jsx("p", { className: "wca-empty", children: t("projects.empty") }, "empty")
										: null,
									projects.length > 0
										? jsx(
												"div",
												{
													className: "wca-cards",
													children: projects.map(project =>
														jsx(ProjectCard, { t, project }, String(project.root))
													)
												},
												"cards"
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

		export function ProjectCard(props) {
			const t = props.t;
			const project = props.project;
			const workers = Array.isArray(project.workers) ? project.workers : [];
			return jsxs(
				"article",
				{
					className: "wca-letter",
					"data-kind": "project",
					children: [
						jsx(
							"div",
							{
								className: "wca-letter-head",
								children: jsx(
									"div",
									{
										className: "wca-letter-origin",
										children: [
											jsx("span", { className: "wca-kind", children: t("projects.kind") }, "kind"),
											jsx("span", { className: "wca-tag", children: t("projects.workerCount", { count: workers.length }) }, "count")
										]
									},
									"origin"
								)
							},
							"head"
						),
						jsx("h3", { className: "wca-letter-title wca-project-path", children: String(project.root ?? "") }, "root"),
						project.exists === false
							? jsx("p", { className: "wca-meta", children: t("projects.rootMissing") }, "missing")
							: null,
						jsx(
							"div",
							{
								className: "wca-letter-body",
								children:
									workers.length === 0
										? jsx("p", { className: "wca-meta", children: t("projects.noWorkers") }, "none")
										: jsx(
												"div",
												{
													className: "wca-project-workers",
													children: workers.map(worker =>
														jsx(ProjectWorkerRow, { t, worker }, String(worker.project))
													)
												},
												"workers"
											)
							},
							"body"
						)
					]
				},
				"card"
			);
		}

		export function ProjectWorkerRow(props) {
			const t = props.t;
			const worker = props.worker;
			const state = worker.state ?? { kind: "unavailable", reason: "no state was returned" };
			const unavailable = state.kind !== "ok";
			const running = Array.isArray(state.running) ? state.running : [];
			const workers = Number.isInteger(state.workers) ? state.workers : running.length;
			return jsxs(
				"div",
				{
					className: "wca-project-worker",
					children: [
						jsxs(
							"div",
							{
								className: "wca-project-worker-head",
								children: [
									jsx("strong", { children: String(worker.project ?? "") }, "project"),
									worker.deployment === null || worker.deployment === undefined
										? jsx("span", { className: "wca-tag", children: t("projects.undeployed") }, "port")
										: jsx(
												"span",
												{ className: "wca-tag", children: t("projects.port", { port: worker.deployment.port }) },
												"port"
											),
									jsx(
										"span",
										{
											className: "wca-tag",
											"data-tone": unavailable ? "error" : running.length > 0 || workers > 0 ? "success" : undefined,
											children: unavailable
												? t("projects.unavailable", { reason: state.reason })
												: running.length > 0 || workers > 0
													? t("projects.running", { count: running.length, workers })
													: t("projects.idle")
										},
										"state"
									)
								]
							},
							"head"
						),
						state.kind === "ok" && typeof worker.deployment?.url === "string" && worker.deployment.url !== ""
							? jsx(
									"p",
									{
										className: "wca-meta wca-project-jump",
										children: jsx(
											"a",
											{
												href: worker.deployment.url,
												target: "_blank",
												rel: "noreferrer",
												children: t("projects.openFullUi")
											},
											"link"
										)
									},
									"jump"
								)
							: null,
						jsx("p", { className: "wca-meta wca-project-path", children: String(worker.path ?? "") }, "path"),
						running.length > 0
							? jsx(
									"ul",
									{
										className: "wca-project-running",
										children: running.map(ticket =>
											jsx("li", { children: String(ticket.title ?? "") || String(ticket.id ?? "") }, String(ticket.id))
										)
									},
									"running"
								)
							: null,
						Number.isInteger(state.queued) && state.queued > 0
							? jsx("p", { className: "wca-meta", children: t("projects.queued", { count: state.queued }) }, "queued")
							: null,
						typeof state.setupProblem === "string" && state.setupProblem !== ""
							? jsx(
									"p",
									{ className: "wca-meta", children: t("projects.setup", { problem: state.setupProblem }) },
									"setup"
								)
							: null
					]
				},
				"worker"
			);
		}
		//#endregion

