		/** Namespace of this package's locale dictionaries and slot declarations. */
		export const NS = "wheelchair-agent-webui";
		/**
		* Id of the wheelchair-agent UI home panel. It is shared by the sidebar row
		* and the `main` page registration, and it is the same in both languages: the
		* panel is the product entry, whose first section is the review inbox.
		*/
		export const PANEL_ID = "wheelchair-agent";
		/** The two JSON endpoints the inbox already serves; the panel only reads them. */
		export const ITEMS_URL = "/wheelchair-inbox/items";
		export const REVIEW_URL = "/wheelchair-inbox/review";
		/** The one settings endpoint: GET the snapshot, PUT one staged change set with its revision. */
		export const SETTINGS_URL = "/wheelchair-settings";
		export const PROJECTS_URL = "/wheelchair-projects";
		export const PROJECTS_REFRESH_MS = 30000;
