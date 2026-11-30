//! Drift gate for the one deliberate duplication: the panel's copy of the
//! webui CSS. The test disappears together with `webui/src` in the step that
//! deletes the old single-file bundle.

use std::fs;
use std::path::{Path, PathBuf};

use wca_panel::PANEL_CSS;

fn source_path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("webui/src")
        .join(name)
}

fn template(path: &Path) -> String {
    let source = fs::read_to_string(path).unwrap_or_else(|error| {
        panic!("cannot read {}: {error}", path.display());
    });
    let start = source
        .find('`')
        .expect("template literal starts with a backtick");
    let end = source
        .rfind('`')
        .expect("template literal ends with a backtick");
    assert!(
        start < end,
        "{} does not contain a complete template literal",
        path.display()
    );
    source[start + 1..end].to_string()
}

#[test]
fn panel_css_is_byte_identical_to_the_webui_templates() {
    let head = template(&source_path("css-head.js"));
    let tail = template(&source_path("css-tail.js"));
    let expected = format!("{head}{tail}");

    assert_eq!(
        expected.len(),
        PANEL_CSS.len(),
        "crates/wca-panel/assets/panel.css is {} bytes but webui's templates produce {} bytes",
        PANEL_CSS.len(),
        expected.len()
    );
    assert_eq!(
        expected.as_bytes(),
        PANEL_CSS.as_bytes(),
        "crates/wca-panel/assets/panel.css drifted from webui/src/css-*.js"
    );
}
