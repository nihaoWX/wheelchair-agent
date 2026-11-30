		/**
		 * The dsh-side adapter for the standalone Rust panel.
		 *
		 * The Rust server owns the whole UI; dsh only embeds it. The token is read on
		 * every render from `<data root>/panel-token` by the host route, never cached in
		 * the client bundle and never substituted by a same-origin cookie.
		 */
		const RUST_PANEL_URL = "/wheelchair-rust-panel";

		export function RustPanelPage() {
			const [state, setState] = react.useState({ loading: true, url: "", error: "" });
			react.useEffect(() => {
				let alive = true;
				(async () => {
					try {
						const response = await fetch(RUST_PANEL_URL, {
							headers: { accept: "application/json" },
							cache: "no-store"
						});
						if (!response.ok) throw new Error(`HTTP ${response.status}`);
						const payload = await response.json();
						if (!alive) return;
						if (typeof payload.url !== "string" || payload.url === "") {
							throw new Error("the host did not return a panel URL");
						}
						setState({ loading: false, url: payload.url, error: "" });
					} catch (error) {
						if (alive) setState({ loading: false, url: "", error: String(error?.message ?? error) });
					}
				})();
				return () => {
					alive = false;
				};
			}, []);
			if (state.error !== "") {
				return jsxs("div", {
					className: "wca-page",
					"data-wca-style": "fluid",
					children: [
						jsx("header", { className: "wca-head", children: jsx("h1", { className: "wca-title", children: "面板无法打开" }) }, "head"),
						jsxs("div", {
							className: "wca-feature",
							children: [
								jsx("p", { className: "wca-feature-desc", children: "Rust 面板还没有启动，或 token 文件不可读。" }, "desc"),
								jsx("p", { className: "wca-status", children: state.error }, "error"),
								jsx("p", { className: "wca-hint", children: "先运行 wheelchair-agent panel ui start，然后刷新。" }, "hint")
							]
						}, "body")
					]
				});
			}
			return jsx("iframe", {
				title: "wheelchair-agent panel",
				src: state.url === "" ? "about:blank" : state.url,
				sandbox: "allow-scripts allow-forms allow-same-origin",
				referrerPolicy: "no-referrer",
				style: { display: "block", width: "100%", height: "calc(100vh - 75px)", border: "0", background: "transparent" }
			});
		}
