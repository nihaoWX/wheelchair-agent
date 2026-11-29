import { SETTINGS_URL } from './boot.js'
import { styleOf } from './state.js'
import { InboxSection } from './inbox-view.js'
import { SettingsSection } from './settings.js'
import { HooksSection } from './hooks-view.js'
import { ProjectsSection } from './projects.js'
		/**
		* The features this page hosts. Adding a feature is exactly one array entry plus its
		* component; the feature nav and the active body are generated from this list.
		*/
		export const SECTIONS = [
			{
				id: "inbox",
				labelKey: "section.inbox",
				titleKey: "feature.inbox.title",
				descriptionKey: "feature.inbox.description",
				Component: InboxSection
			},
			{
				id: "settings",
				labelKey: "section.settings",
				titleKey: "feature.settings.title",
				descriptionKey: "feature.settings.description",
				Component: SettingsSection
			},
			{
				id: "hooks",
				labelKey: "section.hooks",
				titleKey: "feature.hooks.title",
				descriptionKey: "feature.hooks.description",
				Component: HooksSection
			},
			{
				id: "projects",
				labelKey: "section.projects",
				titleKey: "feature.projects.title",
				descriptionKey: "feature.projects.description",
				Component: ProjectsSection
			}
		];

		/** The `main` slot page: title, feature navigation, and the active feature panel. */
		export function PanelPage(props) {
			const t = props.t;
			const [active, setActive] = react.useState(SECTIONS[0].id);
			const [focusGroup, setFocusGroup] = react.useState(null);
			const [style, setStyle] = react.useState("fluid");
			const section = SECTIONS.find((candidate) => candidate.id === active) ?? SECTIONS[0];
			const Component = section.Component;
			// Apply the saved style at load. The Settings section calls setStyle after a save and while the
			// operator previews the select, so switching never reloads the page. A failed read keeps the
			// default (fluid) rather than blocking the panel.
			react.useEffect(() => {
				let alive = true;
				(async () => {
					try {
						const response = await fetch(SETTINGS_URL, {
							headers: { accept: "application/json" },
							cache: "no-store"
						});
						if (!response.ok) return;
						const payload = await response.json().catch(() => ({}));
						if (alive) setStyle(styleOf(payload));
					} catch {
						/* old host or offline: keep the browser-side default */
					}
				})();
				return () => {
					alive = false;
				};
			}, []);
			return jsxs(
				"div",
				{
					className: "wca-page",
					"data-wca-style": style,
					children: [
						jsx("style", { children: STYLES }, "style"),
						jsxs(
							"header",
							{
								className: "wca-head",
								children: [
									jsxs(
										"div",
										{
											children: [
												jsx("h1", { className: "wca-title", children: t("panel") }, "title"),
												jsx("p", { className: "wca-subtitle", children: t("panel.subtitle") }, "subtitle")
											]
										},
										"heading"
									)
								]
							},
							"head"
						),
						jsxs(
							"nav",
							{
								className: "wca-nav",
								children: [
									jsx("span", { className: "wca-nav-label", children: t("nav.features") }, "label"),
									jsx(
										"div",
										{
											className: "wca-tabs",
											role: "tablist",
											"aria-label": t("sections.label"),
											children: SECTIONS.map((candidate) =>
												jsx(
													"button",
													{
														type: "button",
														role: "tab",
														id: `wca-tab-${candidate.id}`,
														"aria-controls": `wca-panel-${candidate.id}`,
														className: "wca-tab",
														"aria-selected": candidate.id === section.id,
														onClick: () => {
															setFocusGroup(null);
															setActive(candidate.id);
														},
														children: t(candidate.labelKey)
													},
													candidate.id
												)
											)
										},
										"tabs"
									)
								]
							},
							"nav"
						),
						jsx(
							"div",
							{
								id: `wca-panel-${section.id}`,
								role: "tabpanel",
								"aria-labelledby": `wca-tab-${section.id}`,
								children: jsx(Component, {
									t,
									feature: section,
									onStyleChange: setStyle,
									focusGroup,
									onNavigate: (id, group) => {
										setFocusGroup(typeof group === "string" ? group : null);
										setActive(id);
									}
								})
							},
							"section"
						)
					]
				},
				"page"
			);
		}
		//#endregion
