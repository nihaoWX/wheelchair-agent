import { Markdown } from './markdown.js'
		/**
		* The sidebar glyph: a small inbox outline. The shell passes `size` (and
		* `active`, which this icon does not use); `active` is accepted and ignored so
		* the panel row renders in both wide and narrow columns.
		* @param props - shell-supplied icon presentation.
		* @returns the inbox glyph.
		*/
		export function InboxIcon(props) {
			const size = typeof props?.size === "number" ? props.size : 16;
			return jsxs("svg", {
				width: size,
				height: size,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.4,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				children: [
					jsx("path", { d: "M2 9.5h3l1 1.8h4l1-1.8h3" }, "tray"),
					jsx("path", { d: "M2.8 9.5V4.2A1.2 1.2 0 0 1 4 3h8a1.2 1.2 0 0 1 1.2 1.2v5.3" }, "top"),
					jsx("path", { d: "M2.8 9.5v2.3A1.2 1.2 0 0 0 4 13h8a1.2 1.2 0 0 0 1.2-1.2V9.5" }, "bottom")
				]
			});
		}

		//#region inline SVG glyphs owned by this plugin
		/** The disclosure chevron; rotation is CSS so no second icon is needed. */
		export function ChevronIcon(props) {
			return jsx("svg", {
				className: "wca-chevron",
				"data-open": props.open ? "true" : "false",
				width: 14,
				height: 14,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.5,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				children: jsx("path", { d: "M6 3.5 10.5 8 6 12.5" })
			});
		}
		//#endregion

		//#region Markdown -> React
		//
		// A small, dependency-free CommonMark subset, enough to read a PR body: ATX
		// headings, unordered/ordered (nested) lists, fenced code, inline code, bold,
		// italic, strikethrough, links, blockquotes, horizontal rules, GFM pipe tables
		// and paragraphs. It deliberately does NOT support raw HTML (text becomes React
		// children, so nothing is injected), images, footnotes or math.

