		export const ESCAPABLE = "\\`*_{}[]()#+-.!|>~";
		export const BLOCK_START = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|>|(?:[-*+]|\d+[.)])[ \t])/;

		/** Count the run of one character starting at `at`. */
		export function runLength(text, at, char) {
			let end = at;
			while (end < text.length && text.charAt(end) === char) end += 1;
			return end - at;
		}

		/** Leading spaces of a line; tabs stay literal (collapsing them would corrupt code). */
		export function indentOf(line) {
			let end = 0;
			while (end < line.length && line.charAt(end) === " ") end += 1;
			return end;
		}

		/** Normalize CRLF; tab expansion would corrupt tabs inside fenced code. */
		export function normalizeSource(text) {
			return String(text ?? "").replace(/\r\n?/g, "\n");
		}

		/** A link destination React may follow: absolute http(s), mailto and protocol-relative. */
		export function safeHref(value) {
			const raw = String(value ?? "").trim();
			if (raw === "") return undefined;
			if (!/^(?:https?:|mailto:|\/\/)/i.test(raw)) return undefined;
			try {
				const url = new URL(raw, "https://github.invalid/");
				if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") return raw;
			} catch {
				return undefined;
			}
			return undefined;
		}

		/** http(s) only, for the "open PR" link the inbox item carries. */
		export function safeWebHref(value) {
			try {
				const url = new URL(String(value ?? ""));
				return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
			} catch {
				return undefined;
			}
		}

		/** Parse an inline `[label](destination "title")` at `at`; undefined when malformed. */
		export function parseLink(text, at) {
			if (text.charAt(at) !== "[") return undefined;
			let depth = 0;
			let close = -1;
			for (let index = at; index < text.length; index += 1) {
				const char = text.charAt(index);
				if (char === "\\") {
					index += 1;
					continue;
				}
				if (char === "[") depth += 1;
				else if (char === "]") {
					depth -= 1;
					if (depth === 0) {
						close = index;
						break;
					}
				}
			}
			if (close === -1 || text.charAt(close + 1) !== "(") return undefined;
			let parenthesis = 1;
			let end = -1;
			for (let index = close + 2; index < text.length; index += 1) {
				const char = text.charAt(index);
				if (char === "\\") {
					index += 1;
					continue;
				}
				if (char === "(") parenthesis += 1;
				else if (char === ")") {
					parenthesis -= 1;
					if (parenthesis === 0) {
						end = index;
						break;
					}
				}
			}
			if (end === -1) return undefined;
			const inside = text.slice(close + 2, end).trim();
			const match = /^(<[^<>\s]*>|\S+)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*$/.exec(inside);
			if (match === null) return undefined;
			let destination = match[1];
			if (destination.startsWith("<") && destination.endsWith(">")) destination = destination.slice(1, -1);
			const href = safeHref(destination);
			if (href === undefined) return undefined;
			return { label: text.slice(at + 1, close), href, end: end + 1 };
		}

		/**
		* Render inline Markdown into React children.
		* @param text - inline source, possibly containing soft line breaks.
		* @param keyPrefix - stable prefix for generated keys.
		* @param inLink - true while rendering a link label, where nested links are invalid.
		* @returns React children (strings and elements).
		*/
		export function inlineNodes(text, keyPrefix, inLink = false) {
			const nodes = [];
			let buffer = "";
			const flush = () => {
				if (buffer !== "") {
					nodes.push(buffer);
					buffer = "";
				}
			};
			const push = (element) => {
				flush();
				nodes.push(element);
			};
			let index = 0;
			while (index < text.length) {
				const char = text.charAt(index);
				if (char === "\\") {
					const next = text.charAt(index + 1);
					if (next === "\n") {
						buffer = buffer.replace(/[ \t]+$/, "");
						push(jsx("br", {}, `${keyPrefix}br${nodes.length}`));
						index += 2;
						continue;
					}
					if (ESCAPABLE.includes(next)) {
						buffer += next;
						index += 2;
						continue;
					}
					buffer += char;
					index += 1;
					continue;
				}
				if (char === "\n") {
					if (/[ ]{2,}$/.test(buffer)) {
						buffer = buffer.replace(/[ \t]+$/, "");
						push(jsx("br", {}, `${keyPrefix}br${nodes.length}`));
					} else if (buffer !== "" && !buffer.endsWith(" ")) {
						buffer += " ";
					}
					index += 1;
					continue;
				}
				if (char === "`") {
					const run = runLength(text, index, "`");
					const close = text.indexOf("`".repeat(run), index + run);
					if (close !== -1) {
						let code = text.slice(index + run, close);
						if (code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
						push(jsx("code", { children: code }, `${keyPrefix}code${nodes.length}`));
						index = close + run;
						continue;
					}
					buffer += text.slice(index, index + run);
					index += run;
					continue;
				}
				// Images are unsupported; show their alt text as a plain link to the image, not "!" + link.
				if (char === "!" && !inLink && text.charAt(index + 1) === "[") {
					const image = parseLink(text, index + 1);
					if (image !== undefined) {
						const alt = image.label.trim();
						push(
							jsx(
								"a",
								{
									className: "wca-image-link",
									href: image.href,
									target: "_blank",
									rel: "noopener noreferrer",
									title: image.href,
									children: alt === "" ? "image" : alt
								},
								`${keyPrefix}image${nodes.length}`
							)
						);
						index = image.end;
						continue;
					}
				}
				if (char === "[" && !inLink) {
					const link = parseLink(text, index);
					if (link !== undefined) {
						push(
							jsx(
								"a",
								{
									href: link.href,
									target: "_blank",
									rel: "noopener noreferrer",
									children: inlineNodes(link.label, `${keyPrefix}link${nodes.length}-`, true)
								},
								`${keyPrefix}link${nodes.length}`
							)
						);
						index = link.end;
						continue;
					}
				}
				if (char === "*" || char === "_") {
					const previous = index === 0 ? "" : text.charAt(index - 1);
					// Underscores inside a word (snake_case) are literal; asterisks may sit inside one.
					const intraword = char === "_" && /[A-Za-z0-9]/.test(previous);
					const run = runLength(text, index, char);
					if (run >= 3 && !intraword) {
						const triple = new RegExp(`^\\${char}{3}(?=\\S)([\\s\\S]*?\\S)\\${char}{3}`).exec(
							text.slice(index)
						);
						if (triple !== null) {
							push(
								jsx(
									"strong",
									{
										children: jsx("em", {
											children: inlineNodes(triple[1], `${keyPrefix}emstrong${nodes.length}-`, inLink)
										})
									},
									`${keyPrefix}emstrong${nodes.length}`
								)
							);
							index += triple[0].length;
							continue;
						}
					}
					const strong = new RegExp(`^\\${char}{2}(?=\\S)([\\s\\S]*?\\S)\\${char}{2}`).exec(text.slice(index));
					if (strong !== null && !intraword) {
						push(
							jsx(
								"strong",
								{ children: inlineNodes(strong[1], `${keyPrefix}strong${nodes.length}-`, inLink) },
								`${keyPrefix}strong${nodes.length}`
							)
						);
						index += strong[0].length;
						continue;
					}
					const emphasis = new RegExp(`^\\${char}(?=\\S)([\\s\\S]*?\\S)\\${char}`).exec(text.slice(index));
					if (emphasis !== null && !intraword) {
						push(
							jsx(
								"em",
								{ children: inlineNodes(emphasis[1], `${keyPrefix}em${nodes.length}-`, inLink) },
								`${keyPrefix}em${nodes.length}`
							)
						);
						index += emphasis[0].length;
						continue;
					}
				}
				if (char === "~" && text.charAt(index + 1) === "~") {
					const strike = /^~~(?=\S)([\s\S]*?\S)~~/.exec(text.slice(index));
					if (strike !== null) {
						push(
							jsx(
								"del",
								{ children: inlineNodes(strike[1], `${keyPrefix}del${nodes.length}-`, inLink) },
								`${keyPrefix}del${nodes.length}`
							)
						);
						index += strike[0].length;
						continue;
					}
				}
				buffer += char;
				index += 1;
			}
			flush();
			return nodes;
		}

		/** A single list marker with its indentation and the column its content starts at. */
		export function matchListItem(line) {
			const match = /^([ ]*)([-*+]|\d+[.)])([ \t]+)(.*)$/.exec(line);
			if (match === null) return undefined;
			const marker = match[2];
			return {
				indent: match[1].length,
				marker,
				ordered: /\d/.test(marker.charAt(0)),
				contentColumn: match[1].length + marker.length + Math.min(match[3].length, 4),
				content: match[4]
			};
		}

		/** Split one pipe-table row, honoring code spans and escaped pipes. */
		export function splitTableRow(line) {
			const cells = [];
			let buffer = "";
			let codeRun = 0;
			for (let index = 0; index < line.length; index += 1) {
				const char = line.charAt(index);
				if (char === "\\" && line.charAt(index + 1) === "|") {
					buffer += "|";
					index += 1;
					continue;
				}
				if (char === "`") {
					const run = runLength(line, index, "`");
					codeRun = codeRun === 0 ? run : codeRun === run ? 0 : codeRun;
					buffer += "`".repeat(run);
					index += run - 1;
					continue;
				}
				if (char === "|" && codeRun === 0) {
					cells.push(buffer);
					buffer = "";
					continue;
				}
				buffer += char;
			}
			cells.push(buffer);
			if (cells.length > 0 && cells[0].trim() === "") cells.shift();
			if (cells.length > 0 && cells[cells.length - 1].trim() === "") cells.pop();
			return cells;
		}

		/** Parse a GFM table at `start`; undefined when these lines are not a table. */
		export function parseTable(lines, start, key) {
			if (start + 1 >= lines.length) return undefined;
			const header = lines[start];
			if (!header.includes("|")) return undefined;
			const delimiter = lines[start + 1];
			if (!delimiter.includes("|")) return undefined;
			if (!/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/.test(delimiter)) {
				return undefined;
			}
			const headCells = splitTableRow(header);
			const delimiterCells = splitTableRow(delimiter);
			if (headCells.length === 0 || headCells.length !== delimiterCells.length) return undefined;
			const align = delimiterCells.map((cell) => {
				const value = cell.trim();
				if (value.startsWith(":") && value.endsWith(":")) return "center";
				if (value.endsWith(":")) return "right";
				if (value.startsWith(":")) return "left";
				return undefined;
			});
			let index = start + 2;
			const bodyRows = [];
			while (index < lines.length) {
				const line = lines[index];
				if (line.trim() === "" || !line.includes("|")) break;
				bodyRows.push(splitTableRow(line));
				index += 1;
			}
			const headRow = jsxs(
				"thead",
				{
					children: jsx(
						"tr",
						{
							children: headCells.map((cell, column) =>
								jsx(
									"th",
									{
										style: align[column] === undefined ? undefined : { textAlign: align[column] },
										children: inlineNodes(cell.trim(), `${key}h${column}-`)
									},
									`${key}h${column}`
								)
							)
						},
						`${key}hr`
					)
				},
				`${key}thead`
			);
			const body = jsxs(
				"tbody",
				{
					children: bodyRows.map((row, rowIndex) =>
						jsx(
							"tr",
							{
								children: headCells.map((_cell, column) =>
									jsx(
										"td",
										{
											style: align[column] === undefined ? undefined : { textAlign: align[column] },
											children: inlineNodes(String(row[column] ?? "").trim(), `${key}r${rowIndex}c${column}-`)
										},
										`${key}r${rowIndex}c${column}`
									)
								)
							},
							`${key}r${rowIndex}`
						)
					)
				},
				`${key}tbody`
			);
			return {
				next: index,
				node: jsx(
					"div",
					{
						className: "wca-table-scroll",
						children: jsxs("table", { children: [headRow, bodyRows.length > 0 ? body : null] }, `${key}table`)
					},
					key
				)
			};
		}

		/** Parse one list (nested lists arrive through recursion) starting at `start`. */
		export function parseList(lines, start, key, depth) {
			const first = matchListItem(lines[start]);
			if (first === undefined) return undefined;
			const baseIndent = first.indent;
			const ordered = first.ordered;
			const startNumber = ordered ? Number.parseInt(first.marker, 10) : 1;
			const items = [];
			let index = start;
			let itemKey = 0;
			while (index < lines.length) {
				const marker = matchListItem(lines[index]);
				if (marker === undefined || marker.indent !== baseIndent || marker.ordered !== ordered) break;
				const content = [marker.content];
				let cursor = index + 1;
				while (cursor < lines.length) {
					const line = lines[cursor];
					if (line.trim() === "") {
						let lookahead = cursor + 1;
						while (lookahead < lines.length && lines[lookahead].trim() === "") lookahead += 1;
						if (lookahead >= lines.length) {
							cursor = lines.length;
							break;
						}
						const nextMarker = matchListItem(lines[lookahead]);
						if (nextMarker !== undefined && nextMarker.indent === baseIndent) {
							// A blank line between same-type items keeps one loose list instead of
							// splitting it into two lists (which would restart ordered numbering).
							if (nextMarker.ordered === ordered) cursor = lookahead;
							break;
						}
						if (indentOf(lines[lookahead]) >= marker.contentColumn) {
							content.push("");
							cursor += 1;
							continue;
						}
						break;
					}
					const nextMarker = matchListItem(line);
					if (nextMarker !== undefined && nextMarker.indent === baseIndent) break;
					const indent = indentOf(line);
					if (indent < marker.contentColumn && indent <= baseIndent) break;
					content.push(line.slice(Math.min(indent, marker.contentColumn)));
					cursor += 1;
				}
				items.push({ lines: content, key: `${key}i${itemKey}` });
				itemKey += 1;
				index = cursor;
			}
			const children = items.map((item) => {
				const blocks = renderBlocks(item.lines, `${item.key}-`, depth + 1);
				// A tight list item renders its text directly, not inside a paragraph: unwrap the
				// leading paragraph and keep any nested blocks (sublists, code, tables) after it.
				const firstBlock = blocks.length > 0 ? blocks[0] : undefined;
				const itemChildren =
					firstBlock !== undefined && firstBlock.type === "p"
						? [...firstBlock.props.children, ...blocks.slice(1)]
						: blocks;
				return jsx("li", { children: itemChildren }, item.key);
			});
			return {
				next: index,
				node: ordered
					? jsx("ol", { start: startNumber === 1 ? undefined : startNumber, children }, key)
					: jsx("ul", { children }, key)
			};
		}

		/** Render the block-level Markdown of one document (or one list item). */
		export function renderBlocks(lines, keyPrefix, depth = 0) {
			// A hostile PR body can nest quotes/lists thousands deep; stop before the JavaScript stack
			// runs out and show the remaining source instead of letting a slot crash blank the panel.
			if (depth > 64) {
				return [jsx("pre", { className: "wca-md-deep", children: lines.join("\n") }, `${keyPrefix}deep`)];
			}
			const out = [];
			let index = 0;
			let blockKey = 0;
			const key = () => `${keyPrefix}b${blockKey++}`;
			while (index < lines.length) {
				const line = lines[index];
				if (line.trim() === "") {
					index += 1;
					continue;
				}
				const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
				if (fence !== null) {
					const fenceChar = fence[1].charAt(0);
					const fenceLength = fence[1].length;
					const info = fence[2].trim();
					const language = /^[A-Za-z0-9_+#.-]*/.exec(info)?.[0] ?? "";
					const openIndent = line.length - line.trimStart().length;
					const body = [];
					index += 1;
					while (index < lines.length) {
						const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[index]);
						if (closing !== null && closing[1].charAt(0) === fenceChar && closing[1].length >= fenceLength) {
							index += 1;
							break;
						}
						body.push(lines[index].slice(Math.min(openIndent, indentOf(lines[index]))));
						index += 1;
					}
					out.push(
						jsx(
							"pre",
							{
								"data-language": language === "" ? undefined : language,
								children: jsx("code", { children: body.join("\n") })
							},
							key()
						)
					);
					continue;
				}
				const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
				if (heading !== null) {
					const level = heading[1].length;
					const content = (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
					const headingKey = key();
					out.push(jsx(`h${level}`, { children: inlineNodes(content, `${headingKey}-`) }, headingKey));
					index += 1;
					continue;
				}
				if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
					out.push(jsx("hr", {}, key()));
					index += 1;
					continue;
				}
				const tableKey = key();
				const table = parseTable(lines, index, tableKey);
				if (table !== undefined) {
					out.push(table.node);
					index = table.next;
					continue;
				}
				if (/^ {0,3}>/.test(line)) {
					const quoted = [];
					while (index < lines.length && /^ {0,3}>/.test(lines[index])) {
						quoted.push(lines[index].replace(/^ {0,3}>[ \t]?/, ""));
						index += 1;
					}
					const quoteKey = key();
					out.push(
						jsx("blockquote", { children: renderBlocks(quoted, `${quoteKey}-`, depth + 1) }, quoteKey)
					);
					continue;
				}
				const listKey = key();
				const list = parseList(lines, index, listKey, depth);
				if (list !== undefined) {
					out.push(list.node);
					index = list.next;
					continue;
				}
				const paragraph = [line];
				index += 1;
				while (
					index < lines.length &&
					lines[index].trim() !== "" &&
					!BLOCK_START.test(lines[index]) &&
					!/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(lines[index])
				) {
					paragraph.push(lines[index]);
					index += 1;
				}
				const paragraphKey = key();
				out.push(jsx("p", { children: inlineNodes(paragraph.join("\n"), `${paragraphKey}-`) }, paragraphKey));
			}
			return out;
		}

		/**
		* Render a Markdown document as React elements.
		* @param text - Markdown source.
		* @returns the block elements; an empty array for empty input.
		*/
		export function renderMarkdown(text) {
			const source = normalizeSource(text);
			if (source.trim() === "") return [];
			try {
				return renderBlocks(source.split("\n"), "");
			} catch (error) {
				// Never let an externally supplied body throw past the component: a slot crash blanks
				// the whole main page. Degrade to the raw source instead.
				return [jsx("pre", { className: "wca-md-deep", children: source }, "markdown-fallback")];
			}
		}

		/** Memoized Markdown body; parsing only happens once per distinct PR body. */
		export function Markdown(props) {
			const blocks = react.useMemo(() => renderMarkdown(props.text), [props.text]);
			return jsx("div", { className: "wca-md", children: blocks });
		}
		//#endregion

