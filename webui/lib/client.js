// Hand-authored dsh client entry: the old single-file panel bundle is gone. This file only registers
// the sidebar section and embeds the standalone Rust panel; the panel itself owns the UI.
window.__ModuleLoader__.load({
  id: "wheelchair-agent-webui",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const { jsx, jsxs } = require("react/jsx-runtime");
    const NS = "wheelchair-agent-webui";
    const PANEL_ID = "wheelchair-agent";
    const RUST_PANEL_URL = "/wheelchair-rust-panel";
    const zh = { panel: "wheelchair-agent" };
    const en = { panel: "wheelchair-agent" };

    function InboxIcon(props) {
      return jsxs("svg", {
        width: 16,
        height: 16,
        viewBox: "0 0 16 16",
        fill: "none",
        "aria-hidden": "true",
        ...props,
        children: [
          jsx("path", { d: "M2 3.5h12v9H2z", stroke: "currentColor", strokeWidth: 1.2 }, "a"),
          jsx("path", { d: "M2 9.5h3l1 2h4l1-2h3", stroke: "currentColor", strokeWidth: 1.2 }, "b")
        ]
      });
    }

    function RustPanelPage() {
      const [state, setState] = react.useState({ loading: true, url: "", error: "" });
      const frame = react.useRef(null);
      // The panel is a fixed-height scroller; the iframe must fill the
      // remaining viewport below the host header, whatever its height is.
      react.useEffect(() => {
        const fit = () => {
          const node = frame.current;
          if (node === null) return;
          const top = node.getBoundingClientRect().top;
          node.style.height = `${Math.max(0, window.innerHeight - top)}px`;
        };
        fit();
        window.addEventListener("resize", fit);
        return () => window.removeEventListener("resize", fit);
      }, [state.url]);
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
        return () => { alive = false; };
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
        ref: frame,
        title: "wheelchair-agent panel",
        src: state.url === "" ? "about:blank" : state.url,
        sandbox: "allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox",
        referrerPolicy: "no-referrer",
        style: { display: "block", width: "100%", height: "calc(100vh - 75px)", border: "0", background: "transparent" }
      });
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "wheelchair-agent-webui: dictionaries");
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
        inject: () => ({ t })
      }, RustPanelPage));
    }

    exports.apply = apply;
    exports.inject = ["slots", "locale"];
    return module.exports;
  }
});
