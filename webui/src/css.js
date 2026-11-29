		//#region styles
		//
		// Styling follows the host: the page uses the Plugin Manager page's padding and
		// max-width rhythm, and controls copy the primitive CSS (Button, Tag,
		// SegmentedTabs, DisclosureRow) with a `wca-` prefix so no host class is
		// reused. Every color comes from a `--dsw-alias-*` token; no literal color is
		// hardcoded, so light and dark themes are both the host's call.
import { STYLES_HEAD } from './css-head.js'
import { STYLES_TAIL } from './css-tail.js'
export const STYLES = STYLES_HEAD + STYLES_TAIL
