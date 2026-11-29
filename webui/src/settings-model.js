		/** Visible integer bounds, mirrored from KEY_SPECS for inline feedback; the server enforces them. */
		export const SETTING_LIMITS = {
			"inbox.intervalSeconds": { min: 0, max: 2147483 },
			"injection.intervalMs": { min: 50, max: 3600000 },
			"injection.maxBodyChars": { min: 100, max: 200000 },
			"work.keep": { min: 0, max: 100000 },
			"work.keepDays": { min: 0, max: 36500 }
		};

		/** The install-target repo shape accepted by the settings store: `owner/name` or `name`. */
		export const INSTALL_REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)?$/;

		/** Display order; the template editors form their own group between injection and work. */
		export const SETTINGS_GROUPS = [
			{ id: "style", titleKey: "settings.group.style", keys: ["webui.style"] },
			{ id: "spv", titleKey: "settings.group.spv", keys: ["spv.surface", "spv.webPort"] },
			{ id: "inbox", titleKey: "settings.group.inbox", keys: ["inbox.intervalSeconds"] },
			{ id: "merge", titleKey: "settings.group.merge", keys: ["merge.installRepo", "merge.autoMerge"] },
			{ id: "injection", titleKey: "settings.group.injection", keys: ["injection.intervalMs", "injection.maxBodyChars"] },
			{ id: "templates", titleKey: "settings.group.templates", templates: true },
			{ id: "work", titleKey: "settings.group.work", keys: ["work.keep", "work.keepDays", "work.sweepOnMount"] }
		];

		export const SETTING_SOURCE_KEYS = {
			file: "settings.source.file",
			config: "settings.source.config",
			env: "settings.source.env",
			default: "settings.source.default"
		};

		/** The preset a template is editing: the active one, else the built-in default. */
		export function activePreset(template) {
			const presets = Array.isArray(template?.presets) ? template.presets : [];
			const wanted = String(template?.active ?? "default");
			const found = presets.find((preset) => String(preset?.name ?? "") === wanted);
			if (found !== undefined) return found;
			const builtin = presets.find((preset) => preset?.builtin === true || String(preset?.name ?? "") === "default");
			if (builtin !== undefined) return builtin;
			return {
				name: "default",
				text: typeof template?.defaultText === "string" ? template.defaultText : "",
				builtin: true
			};
		}

		/** Every `{...}` token in a text, in order; validation compares it with the declared list. */
		export function placeholderTokens(text) {
			const tokens = [];
			const source = typeof text === "string" ? text : "";
			const pattern = /\{([^{}]*)\}/g;
			for (const match of source.matchAll(pattern)) tokens.push(`{${match[1]}}`);
			return tokens;
		}

		/** One value as text: booleans use the localized On/Off, everything else its string form. */
		export function settingText(t, value) {
			if (typeof value === "boolean") return value ? t("settings.on") : t("settings.off");
			return String(value ?? "");
		}

		/** The draft string for one row; booleans are staged as "true"/"false". */
		export function settingDraft(value) {
			if (typeof value === "boolean") return value ? "true" : "false";
			return String(value ?? "");
		}

		export function valueDraftsOf(snapshot) {
			const drafts = {};
			for (const row of Array.isArray(snapshot?.rows) ? snapshot.rows : []) {
				drafts[String(row.key)] = settingDraft(row.value);
			}
			return drafts;
		}

		/** Custom presets of a stored template; the built-in default is never part of the draft set. */
		export function customPresetsOf(template) {
			const customs = {};
			for (const preset of Array.isArray(template?.presets) ? template.presets : []) {
				if (preset?.builtin === true) continue;
				const name = String(preset?.name ?? "");
				if (name === "" || name === "default") continue;
				customs[name] = String(preset?.text ?? "");
			}
			return customs;
		}

		export function templateDraftsOf(snapshot) {
			const drafts = {};
			for (const id of Object.keys(snapshot?.templates ?? {})) {
				const template = snapshot.templates[id];
				drafts[id] = {
					active: String(template?.active ?? "default"),
					presets: customPresetsOf(template)
				};
			}
			return drafts;
		}

		/** The text of the preset the draft edits; the built-in default is immutable text. */
		export function templateDraftText(template, draft) {
			if (draft === undefined || draft.active === "default") return String(template?.defaultText ?? "");
			const text = draft.presets?.[draft.active];
			return typeof text === "string" ? text : String(template?.defaultText ?? "");
		}

		/** Whether the draft's active preset differs from the stored one. */
		export function templateActiveChanged(template, draft) {
			return draft.active !== String(template?.active ?? "default");
		}

		/** Whether the draft's custom preset set (names or texts) differs from the stored set. */
		export function templateCustomsChanged(template, draft) {
			const before = customPresetsOf(template);
			const after = draft.presets ?? {};
			const names = new Set([...Object.keys(before), ...Object.keys(after)]);
			for (const name of names) if (before[name] !== after[name]) return true;
			return false;
		}

		export function templateDraftChanged(template, draft) {
			return templateActiveChanged(template, draft) || templateCustomsChanged(template, draft);
		}

		/**
		* The PUT shape of a custom preset set: `{ name: { text } }`. `builtin` is the server's business and
		* the built-in `default` preset is always preserved server-side, so neither is sent; sending raw
		* strings here is the 400 that used to make every preset action dead.
		*/
		export function presetPayload(presets) {
			const payload = {};
			for (const [name, text] of Object.entries(presets ?? {})) payload[name] = { text: String(text) };
			return payload;
		}

		/** Mirror validateTemplate(): unknown token, missing required token, then the length limit. */
		export function templateTextError(template, text, t) {
			const placeholders = Array.isArray(template?.placeholders) ? template.placeholders.map(String) : [];
			const allowed = new Set(placeholders);
			const seen = new Set();
			for (const token of placeholderTokens(text)) {
				const name = token.slice(1, -1);
				if (!allowed.has(name)) {
					return t("settings.template.error.unknown", {
						token,
						allowed: placeholders.map((item) => `{${item}}`).join(", ")
					});
				}
				seen.add(name);
			}
			for (const name of Array.isArray(template?.required) ? template.required : []) {
				if (!seen.has(String(name))) return t("settings.template.error.required", { token: `{${name}}` });
			}
			const limit = Number(template?.limit);
			if (Number.isFinite(limit) && text.length > limit) {
				return t("settings.template.error.limit", { limit, count: text.length });
			}
			return "";
		}

		/** Every custom preset must pass the server's rules before the draft can be saved. */
		export function templateSaveError(template, draft, t) {
			for (const [name, text] of Object.entries(draft.presets ?? {})) {
				const message = templateTextError(template, text, t);
				if (message !== "") return t("settings.template.error.preset", { name, message });
			}
			return "";
		}

		export function settingDraftChanged(row, draft) {
			if (typeof row.value === "boolean") return (draft === "true") !== row.value;
			if (typeof row.value === "number") return String(draft).trim() !== String(row.value);
			return String(draft).trim() !== String(row.value ?? "");
		}

		/** The typed value of a valid draft; only called after settingDraftError() returned "". */
		export function settingDraftValue(row, draft) {
			if (typeof row.value === "boolean") return draft === "true";
			if (typeof row.value === "number") return Number(String(draft).trim());
			return String(draft).trim();
		}

		export function settingDraftError(row, draft, t) {
			if (typeof row.value === "boolean") return "";
			const text = String(draft ?? "").trim();
			if (typeof row.value === "number") {
				if (!/^-?\d+$/.test(text)) return t("settings.error.number");
				const value = Number(text);
				if (!Number.isFinite(value) || !Number.isInteger(value)) return t("settings.error.number");
				const limit = SETTING_LIMITS[row.key];
				if (limit !== undefined && (value < limit.min || value > limit.max)) {
					return t("settings.error.range", { min: limit.min, max: limit.max });
				}
				return "";
			}
			if (row.key === "merge.installRepo" && !INSTALL_REPO.test(text)) return t("settings.error.repo");
			return "";
		}

		/**
		* Diff the drafts against the snapshot. Only changed rows enter `values`; staged resets stay
		* apart so the same PUT can say "remove the override" without re-sending a value. A changed but
		* invalid draft produces an inline error and is not staged.
		*/
		export function stagedChanges(snapshot, drafts, templateDrafts, resets, t) {
			const values = {};
			const valueErrors = {};
			for (const row of Array.isArray(snapshot?.rows) ? snapshot.rows : []) {
				const key = String(row.key);
				const draft = drafts[key];
				if (draft === undefined || resets.has(key)) continue;
				if (!settingDraftChanged(row, draft)) continue;
				const error = settingDraftError(row, draft, t);
				if (error !== "") valueErrors[key] = error;
				else values[key] = settingDraftValue(row, draft);
			}
			const templates = {};
			const templateErrors = {};
			for (const id of Object.keys(templateDrafts)) {
				const template = snapshot?.templates?.[id];
				const draft = templateDrafts[id];
				if (template === undefined || draft === undefined) continue;
				if (!templateDraftChanged(template, draft)) continue;
				const error = templateSaveError(template, draft, t);
				if (error !== "") {
					templateErrors[id] = error;
					continue;
				}
				// Send only the parts that changed: an activate-only change omits `presets`, so the server
				// keeps the stored customs; a text/edit/delete change sends the new custom set.
				const entry = {};
				if (templateActiveChanged(template, draft)) entry.active = draft.active;
				if (templateCustomsChanged(template, draft)) entry.presets = presetPayload(draft.presets);
				templates[id] = entry;
			}
			return { values, valueErrors, templates, templateErrors, reset: [...resets] };
		}

		export function presetNameError(name, presets, t) {
			const value = String(name ?? "").trim();
			if (value === "") return t("settings.template.error.nameEmpty");
			if (value.length > 64) return t("settings.template.error.nameLong");
			if (/[\u0000-\u001f\u007f]/.test(value)) return t("settings.template.error.nameControl");
			if (value === "default") return t("settings.template.error.nameDefault");
			// Prototype keys are not safe dictionary entries; refuse them here so the page never stages a
			// preset the server has to reject (and so a name like __proto__ cannot mutate the draft object).
			if (value === "__proto__" || value === "prototype" || value === "constructor") {
				return t("settings.template.error.nameReserved");
			}
			if (Object.hasOwn(presets ?? {}, value)) return t("settings.template.error.nameExists");
			return "";
		}

		/** Attach a server 400 to the row/template it names; an unrecognized message stays page-level. */
		export function fieldOfMessage(message) {
			const text = String(message ?? "");
			for (const group of SETTINGS_GROUPS) {
				for (const key of group.keys ?? []) if (text.includes(key)) return key;
			}
			for (const id of Object.keys({ injection: true, prIssue: true, spvObjection: true })) {
				if (text.includes(`"${id}"`) || text.includes(`'${id}'`)) return id;
			}
			return "";
		}

