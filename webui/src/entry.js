import { NS, PANEL_ID } from './boot.js'
import { en, zh } from './i18n.js'
import { InboxIcon } from './icons.js'
import { INBOX_REFRESH_MS, clearsArrival, createDraftStore, freshItemIndices, itemDraftKey, letterTimeOf, restoreSettingsDrafts, sanitizeInboxDraft, sourceSummary, styleOf } from './state.js'
import { InboxItem, dayKeyOf, groupByDay, kindOfItem, stateOf, statusOf } from './inbox.js'
import { DayGroup } from './inbox-view.js'
import { activePreset, placeholderTokens, presetNameError, stagedChanges, templateDraftsOf, valueDraftsOf } from './settings-model.js'
import { hookLabelError, hookRunTime, hookStatusText, nextHookLabels } from './hooks.js'
import { PanelPage } from './panel.js'
import { RustPanelPage } from './rust-panel.js'

		export const inject = ["slots", "locale"];
		/**
		* Fill the sidebar panel list and the main page with the review inbox.
		* @param ctx - client root context.
		*/
		export function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en
			}), "wheelchair-agent-webui: dictionaries");
			const t = ctx.locale.bind(NS);
			ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist",
				id: PANEL_ID,
				order: 10,
				locale: NS,
				label: () => t("panel")
			}, InboxIcon));
			ctx.slots.inject("main", () => ctx.slots.register({
				name: "main",
				key: PANEL_ID,
				locale: NS,
				inject: () => ({
					t
				})
			}, RustPanelPage));
		}
		export function installExports(exports) {
		exports.apply = apply;
		exports.inject = inject;
		/* Pure helpers exposed for the offline UI-status test; not a slot/module API. */
		exports.__test = {
			statusOf,
			stateOf,
			kindOfItem,
			activePreset,
			placeholderTokens,
			stagedChanges,
			valueDraftsOf,
			templateDraftsOf,
			presetNameError,
			STYLES,
			styleOf,
			itemDraftKey,
			freshItemIndices,
			INBOX_REFRESH_MS,
			sanitizeInboxDraft,
			createDraftStore,
			restoreSettingsDrafts,
			sourceSummary,
			groupByDay,
			dayKeyOf,
			letterTimeOf,
			clearsArrival,
			InboxItem,
			DayGroup,
			nextHookLabels,
			hookLabelError,
			hookRunTime,
			hookStatusText
		};
	}
