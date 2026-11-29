import { groupByDay } from './inbox.js'
		//#endregion

		//#region style + draft helpers

		/** localStorage keys: one map keyed by item id, one envelope for the settings form. */
		export const INBOX_DRAFT_KEY = "wheelchair-agent:inbox-drafts:v1";
		export const SETTINGS_DRAFT_KEY = "wheelchair-agent:settings-drafts:v1";
		export const DRAFT_MODES = new Set(["approve", "issue"]);
		/** The settings draft survives section switches even when localStorage is denied. */
		export let settingsDraftMemory = null;
		/** How often the panel re-reads the inbox while it is open (the host poller runs separately). */
		export const INBOX_REFRESH_MS = 60000;

		/**
		* The stored style with a safe default. Unknown values are passed through so a third style added
		* later only needs its own [data-wca-style] CSS block; the base layout is the fallback.
		*/
		export function styleOf(snapshot) {
			const raw = snapshot?.effective?.["webui.style"] ?? snapshot?.values?.["webui.style"];
			const value = String(raw ?? "").trim();
			return value === "" ? "fluid" : value;
		}

		/** A stable draft key: the item id, exactly as the inbox list keys its rows. */
		export function itemDraftKey(item) {
			return String(item?.id ?? item?.pr ?? "");
		}

		/**
		* The arrival indexes for one refresh: only ids absent from the previous response animate, and the
		* index gives each one its 30ms stagger. A whole-list refresh therefore never replays the animation.
		*/
		export function freshItemIndices(previousIds, list) {
			const next = new Map();
			if (previousIds === null) return next;
			let index = 0;
			for (const item of list) {
				const id = itemDraftKey(item);
				if (!previousIds.has(id)) next.set(id, index++);
			}
			return next;
		}

		/** One review draft in the only shape the form understands; anything else is discarded. */
		export function sanitizeInboxDraft(draft) {
			if (draft === null || typeof draft !== "object" || Array.isArray(draft)) return undefined;
			const mode = String(draft.mode ?? "");
			if (!DRAFT_MODES.has(mode)) return undefined;
			return { mode, text: typeof draft.text === "string" ? draft.text : "" };
		}

		/**
		* A tiny JSON map over localStorage, keyed by item id, with an in-memory fallback when storage is
		* unavailable (privacy mode, a sandboxed frame). Dependency-injected storage keeps it testable.
		*/
		export function createDraftStore(storage, key) {
			let memory = null;
			const readAll = () => {
				let raw;
				try {
					raw = storage === null || storage === undefined ? memory : storage.getItem(key);
				} catch {
					raw = null;
				}
				if (typeof raw !== "string" || raw === "") return {};
				try {
					const parsed = JSON.parse(raw);
					return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
				} catch {
					return {};
				}
			};
			const writeAll = (all) => {
				const text = JSON.stringify(all);
				try {
					if (storage === null || storage === undefined) memory = text;
					else storage.setItem(key, text);
				} catch {
					memory = text;
				}
			};
			const store = {
				all() {
					return readAll();
				},
				get(id) {
					return sanitizeInboxDraft(readAll()[itemDraftKey({ id })]);
				},
				set(id, draft) {
					const clean = sanitizeInboxDraft(draft);
					const all = readAll();
					if (clean === undefined) delete all[itemDraftKey({ id })];
					else all[itemDraftKey({ id })] = clean;
					writeAll(all);
					return clean;
				},
				clear(id) {
					const all = readAll();
					delete all[itemDraftKey({ id })];
					writeAll(all);
				},
			};
			return store;
		}

		/** The browser's localStorage, or null when the frame denies it. */
		export function browserStorage() {
			try {
				return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
			} catch {
				return null;
			}
		}

		/**
		* Restore the settings form after leaving the section. A stored envelope belongs to the revision it
		* was drafted against: when the server moved on, the stale draft is dropped instead of being replayed.
		* Only keys/templates that still exist survive.
		*/
		export function restoreSettingsDrafts(snapshot, stored) {
			const empty = { valueDrafts: {}, templateDrafts: {}, resets: new Set() };
			if (snapshot === null || typeof snapshot !== "object") return empty;
			if (stored === null || typeof stored !== "object") return empty;
			if (Number(stored.revision) !== Number(snapshot.revision)) return empty;
			const rows = new Set((Array.isArray(snapshot.rows) ? snapshot.rows : []).map((row) => String(row.key)));
			const templates = new Set(Object.keys(snapshot.templates ?? {}));
			const valueDrafts = {};
			for (const [key, value] of Object.entries(stored.valueDrafts ?? {})) {
				if (rows.has(key) && typeof value === "string") valueDrafts[key] = value;
			}
			const templateDrafts = {};
			for (const [id, draft] of Object.entries(stored.templateDrafts ?? {})) {
				if (!templates.has(id) || draft === null || typeof draft !== "object") continue;
				const active = typeof draft.active === "string" ? draft.active : "default";
				const presets = {};
				for (const [name, text] of Object.entries(draft.presets ?? {})) {
					if (typeof text === "string" && name !== "default" && name !== "") presets[name] = text;
				}
				templateDrafts[id] = { active, presets };
			}
			const resets = new Set();
			for (const key of Array.isArray(stored.resets) ? stored.resets : []) {
				if (rows.has(String(key))) resets.add(String(key));
			}
			return { valueDrafts, templateDrafts, resets };
		}

		/** Count the layers actually in effect, for the one quiet line above the groups. */
		export function sourceSummary(snapshot) {
			const counts = { file: 0, config: 0, env: 0, default: 0 };
			for (const row of Array.isArray(snapshot?.rows) ? snapshot.rows : []) {
				const source = String(row.source ?? "default");
				if (Object.hasOwn(counts, source)) counts[source] += 1;
			}
			return counts;
		}

		//#region data + components

		/** Format one timestamp for the review list. */
		export function formatTime(value) {
			const date = new Date(String(value ?? ""));
			if (Number.isNaN(date.getTime())) return String(value ?? "");
			return date.toLocaleString(undefined, { hour12: false });
		}

		/**
		* One letter's own timestamp. It reads the same field `groupByDay` sorts by and includes the
		* time of day because the day heading is no longer painted as a rail label. `title` keeps the
		* complete value that the compact label trims.
		* @param item - inbox item.
		* @returns `{ label, title, datetime }`; `datetime` is undefined for an unparseable value.
		*/
		export function letterTimeOf(item) {
			const value = item?.at ?? item?.createdAt ?? item?.updatedAt;
			const date = new Date(String(value ?? ""));
			if (Number.isNaN(date.getTime())) {
				const raw = String(value ?? "");
				return { label: raw, title: raw, datetime: undefined };
			}
			return {
				label: date.toLocaleString(undefined, {
					month: "short",
					day: "numeric",
					hour: "2-digit",
					minute: "2-digit",
					hour12: false
				}),
				title: date.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" }),
				datetime: date.toISOString()
			};
		}

		/**
		* Whether one `animationend` event is this card's own arrival. The article also runs the
		* approve settle and can host child animations; neither may clear the arrival marker.
		*/
		export function clearsArrival(event) {
			return event?.target === event?.currentTarget && event?.animationName === "wca-arrive";
		}

