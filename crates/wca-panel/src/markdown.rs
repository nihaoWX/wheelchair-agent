//! Small, dependency-free Markdown subset for PR bodies and decision letters.
//!
//! Emits block fragments only; the caller adds `<div class="wca-md">`. Raw HTML
//! is always escaped, images/tables are omitted, and links must be http(s).

use maud::{PreEscaped, Render};

/// Depth cap: deeper quotes/lists flatten instead of recursing, so hostile input cannot exhaust the stack.
const MAX_BLOCK_DEPTH: usize = 24;
const MAX_INLINE_DEPTH: usize = 16;

pub(crate) fn render(body: &str) -> maud::Markup {
    let body = body.replace("\r\n", "\n").replace('\r', "\n");
    if body.trim().is_empty() {
        return maud::Markup::default();
    }
    let lines: Vec<&str> = body.lines().collect();
    let mut out = String::with_capacity(body.len() + 32);
    blocks(&lines, 0, &mut out);
    PreEscaped(out)
}

fn push_escaped(out: &mut String, text: &str) {
    text.render_to(out);
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    push_escaped(&mut out, text);
    out
}

fn blocks(lines: &[&str], depth: usize, out: &mut String) {
    if depth >= MAX_BLOCK_DEPTH {
        let text = lines.iter().map(|l| l.trim()).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ");
        if !text.is_empty() {
            out.push_str(&format!("<p>{}</p>", inline(&text)));
        }
        return;
    }
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if line.trim().is_empty() {
            i += 1;
        } else if let Some(width) = fence_open(line) {
            i = fence(lines, i, width, out);
        } else if let Some((level, text)) = heading(line) {
            out.push_str(&format!("<h{level}>{}</h{level}>", inline(text)));
            i += 1;
        } else if is_hr(line) {
            out.push_str("<hr>");
            i += 1;
        } else if quote_line(line).is_some() {
            i = quote(lines, i, depth, out);
        } else if list_marker(line).is_some() {
            i = list(lines, i, depth, out);
        } else {
            i = paragraph(lines, i, out);
        }
    }
}

fn fence(lines: &[&str], start: usize, width: usize, out: &mut String) -> usize {
    let end = (start + 1..lines.len())
        .find(|&i| fence_close(lines[i], width))
        .unwrap_or(lines.len());
    let code = lines[start + 1..end].join("\n");
    out.push_str(&format!("<pre><code>{}</code></pre>", escape(&code)));
    (end + 1).min(lines.len())
}

fn quote(lines: &[&str], start: usize, depth: usize, out: &mut String) -> usize {
    let inner: Vec<&str> = lines[start..]
        .iter()
        .map(|line| quote_line(line))
        .take_while(|line| line.is_some())
        .flatten()
        .collect();
    if inner.iter().any(|line| !line.trim().is_empty()) {
        out.push_str("<blockquote>");
        blocks(&inner, depth + 1, out);
        out.push_str("</blockquote>");
    }
    start + inner.len()
}

fn paragraph(lines: &[&str], start: usize, out: &mut String) -> usize {
    let mut parts = Vec::new();
    let mut i = start;
    while i < lines.len() && !lines[i].trim().is_empty() && (i == start || !starts_block(lines[i])) {
        parts.push(lines[i].trim());
        i += 1;
    }
    out.push_str(&format!("<p>{}</p>", inline(&parts.join(" "))));
    i
}

fn list(lines: &[&str], start: usize, depth: usize, out: &mut String) -> usize {
    let Some(first) = list_marker(lines[start]) else {
        return start + 1;
    };
    let (base, ordered) = (indent(lines[start]), first.ordered);
    if ordered && first.number != 1 {
        out.push_str(&format!("<ol start=\"{}\">", first.number));
    } else {
        out.push_str(if ordered { "<ol>" } else { "<ul>" });
    }

    let mut i = start;
    loop {
        if i >= lines.len() {
            break;
        }
        let Some(marker) = list_marker(lines[i]).filter(|m| m.ordered == ordered && indent(lines[i]) == base) else {
            break;
        };
        let mut item = vec![lines[i][marker.content_start..].to_string()];
        let mut j = i + 1;
        while j < lines.len() && !lines[j].trim().is_empty() && indent(lines[j]) > base {
            item.push(lines[j][indent(lines[j]).min(base + 2)..].to_string());
            j += 1;
        }
        let refs: Vec<&str> = item.iter().map(String::as_str).collect();
        let mut inner = String::new();
        blocks(&refs, depth + 1, &mut inner);
        out.push_str(&format!("<li>{}</li>", tighten(inner)));
        i = next_nonblank(lines, j);
        if i >= lines.len()
            || !list_marker(lines[i]).map_or(false, |m| m.ordered == ordered && indent(lines[i]) == base)
        {
            break;
        }
    }
    out.push_str(if ordered { "</ol>" } else { "</ul>" });
    i
}

/// Drops the `<p>` around a list item's first paragraph, so tight items render as `<li>text<ul>…</ul></li>`.
fn tighten(html: String) -> String {
    if html.starts_with("<p>") { html.replacen("<p>", "", 1).replacen("</p>", "", 1) } else { html }
}

fn starts_block(line: &str) -> bool {
    fence_open(line).is_some() || heading(line).is_some() || is_hr(line) || quote_line(line).is_some() || list_marker(line).is_some()
}

fn next_nonblank(lines: &[&str], from: usize) -> usize {
    (from..lines.len()).find(|&i| !lines[i].trim().is_empty()).unwrap_or(lines.len())
}

fn indent(line: &str) -> usize { line.len() - line.trim_start_matches(' ').len() }

fn unindent_three(line: &str) -> &str { &line[indent(line).min(3)..] }

fn count_prefix(text: &str, ch: char) -> usize { text.len() - text.trim_start_matches(ch).len() }

fn fence_open(line: &str) -> Option<usize> {
    let width = count_prefix(unindent_three(line), '`');
    (width >= 3).then_some(width)
}

fn fence_close(line: &str, width: usize) -> bool {
    let rest = unindent_three(line);
    let run = count_prefix(rest, '`');
    run >= width && rest[run..].trim().is_empty()
}

fn heading(line: &str) -> Option<(usize, &str)> {
    let rest = unindent_three(line);
    let level = count_prefix(rest, '#');
    if !(1..=6).contains(&level) {
        return None;
    }
    match rest[level..].strip_prefix(' ') {
        Some(text) => Some((level, text.trim())),
        None if rest.len() == level => Some((level, "")),
        None => None,
    }
}

fn is_hr(line: &str) -> bool {
    let marks: Vec<char> = unindent_three(line)
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect();
    marks.len() >= 3 && matches!(marks[0], '-' | '*' | '_') && marks.iter().all(|ch| *ch == marks[0])
}

fn quote_line(line: &str) -> Option<&str> {
    let rest = unindent_three(line).strip_prefix('>')?;
    Some(rest.strip_prefix(' ').unwrap_or(rest))
}

struct ListMarker {
    ordered: bool,
    number: usize,
    content_start: usize,
}

fn list_marker(line: &str) -> Option<ListMarker> {
    let ind = indent(line);
    if ind > 3 {
        return None;
    }
    let rest = &line[ind..];
    let first = rest.chars().next()?;
    if matches!(first, '-' | '*' | '+') {
        let after = &rest[1..];
        if after.is_empty() || after.starts_with(' ') {
            return Some(ListMarker {
                ordered: false,
                number: 1,
                content_start: ind + 1 + usize::from(after.starts_with(' ')),
            });
        }
    }
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let after = rest[digits..]
        .strip_prefix('.')
        .or_else(|| rest[digits..].strip_prefix(')'))?;
    if !(after.is_empty() || after.starts_with(' ')) {
        return None;
    }
    Some(ListMarker {
        ordered: true,
        number: rest[..digits].parse().ok()?,
        content_start: ind + digits + 1 + usize::from(after.starts_with(' ')),
    })
}

fn inline(text: &str) -> String {
    inline_at(text, 0)
}

fn inline_at(text: &str, depth: usize) -> String {
    if depth >= MAX_INLINE_DEPTH {
        return escape(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut previous = None;
    while let Some(pos) = rest.find(|ch: char| matches!(ch, '*' | '_' | '~' | '`' | '[')) {
        push_escaped(&mut out, &rest[..pos]);
        previous = rest[..pos].chars().last().or(previous);
        let tail = &rest[pos..];
        match inline_one(tail, previous, depth) {
            Some((html, used)) => {
                out.push_str(&html);
                previous = tail[..used].chars().last();
                rest = &tail[used..];
            }
            None => {
                let width = tail.chars().next().map_or(1, char::len_utf8);
                push_escaped(&mut out, &tail[..width]);
                previous = tail[..width].chars().next();
                rest = &tail[width..];
            }
        }
    }
    push_escaped(&mut out, rest);
    out
}

fn inline_one(text: &str, previous: Option<char>, depth: usize) -> Option<(String, usize)> {
    let first = text.chars().next()?;
    if first == '`' {
        return code_span(text);
    }
    if first == '[' {
        return link(text, depth);
    }
    let (open, tag) = if text.starts_with("**") || text.starts_with("__") {
        (&text[..2], "strong")
    } else if text.starts_with("~~") {
        (&text[..2], "del")
    } else if first == '*' || first == '_' {
        (&text[..1], "em")
    } else {
        return None;
    };
    if open.starts_with('_') && previous.map_or(false, char::is_alphanumeric) {
        return None;
    }
    let close = find_close(&text[open.len()..], open)?;
    let inner = &text[open.len()..open.len() + close];
    if inner.is_empty()
        || inner.chars().next()?.is_whitespace()
        || inner.chars().last()?.is_whitespace()
    {
        return None;
    }
    let after = open.len() + close + open.len();
    if open.starts_with('_') && text[after..].chars().next().map_or(false, char::is_alphanumeric) {
        return None;
    }
    Some((format!("<{tag}>{}</{tag}>", inline_at(inner, depth + 1)), after))
}

fn find_close(text: &str, open: &str) -> Option<usize> {
    if open.len() == 2 {
        return text.find(open);
    }
    let mut from = 0;
    while let Some(pos) = text[from..].find(open) {
        let at = from + pos;
        if !text[at + 1..].starts_with(open) && !text[..at].ends_with(open) {
            return Some(at);
        }
        from = at + 1;
    }
    None
}

fn code_span(text: &str) -> Option<(String, usize)> {
    let width = count_prefix(text, '`');
    let rest = &text[width..];
    let mut from = 0;
    while let Some(pos) = rest[from..].find('`') {
        let at = from + pos;
        let run = count_prefix(&rest[at..], '`');
        if run == width {
            let mut content = &rest[..at];
            if content.len() >= 2
                && content.starts_with(' ')
                && content.ends_with(' ')
                && !content.trim().is_empty()
            {
                content = &content[1..content.len() - 1];
            }
            return Some((format!("<code>{}</code>", escape(content)), width + at + width));
        }
        from = at + run;
    }
    None
}

fn link(text: &str, depth: usize) -> Option<(String, usize)> {
    let close = text.find(']')?;
    let rest = text[close..].strip_prefix("](")?;
    let mut parens = 1usize;
    let mut end = None;
    for (offset, ch) in rest.char_indices() {
        match ch {
            '(' => parens += 1,
            ')' => {
                parens -= 1;
                if parens == 0 {
                    end = Some(offset);
                    break;
                }
            }
            _ => {}
        }
    }
    let end = end?;
    let (label, url) = (&text[1..close], &rest[..end]);
    let used = close + 2 + end + 1;
    Some(match safe_href(url) {
        Some(href) => (
            format!("<a href=\"{}\" rel=\"noopener noreferrer\">{}</a>", escape(href), inline_at(label, depth + 1)),
            used,
        ),
        None => (inline_at(label, depth + 1), used),
    })
}

fn safe_href(value: &str) -> Option<&str> {
    let value = value.trim();
    if value.is_empty() || value.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return None;
    }
    let lower = value.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))?;
    (!rest.is_empty()).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::render;

    fn out(body: &str) -> String {
        render(body).into_string()
    }

    #[test]
    fn escapes_raw_html() {
        assert_eq!(out("<script>alert(1)</script>"), "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
    }

    #[test]
    fn renders_atx_headings() {
        assert_eq!(out("# One\n\n###### Six"), "<h1>One</h1><h6>Six</h6>");
    }

    #[test]
    fn renders_bold_italic_and_strikethrough() {
        assert_eq!(out("**bold** *italic* _also_ ~~gone~~"), "<p><strong>bold</strong> <em>italic</em> <em>also</em> <del>gone</del></p>");
    }

    #[test]
    fn renders_inline_code_with_angle_brackets() {
        assert_eq!(out("use `<div>` and `a & b`"), "<p>use <code>&lt;div&gt;</code> and <code>a &amp; b</code></p>");
    }

    #[test]
    fn fenced_code_is_escaped_and_not_parsed() {
        assert_eq!(out("```rust\n**bold** <script>\n```"), "<pre><code>**bold** &lt;script&gt;</code></pre>");
        assert_eq!(out("```\n**x**"), "<pre><code>**x**</code></pre>");
    }

    #[test]
    fn allows_safe_https_links() {
        assert_eq!(out("[docs](https://example.com/a?b=1)"), "<p><a href=\"https://example.com/a?b=1\" rel=\"noopener noreferrer\">docs</a></p>");
    }

    #[test]
    fn rejects_javascript_links() {
        let html = out("[click](javascript:alert(1))");
        assert_eq!(html, "<p>click</p>");
        assert!(!html.contains("href"));
    }

    #[test]
    fn renders_nested_unordered_and_ordered_lists() {
        assert_eq!(out("- one\n  - inner\n    1. deep\n- two"), "<ul><li>one<ul><li>inner<ol><li>deep</li></ol></li></ul></li><li>two</li></ul>");
    }

    #[test]
    fn renders_blockquotes() {
        assert_eq!(out("> quoted **text**\n> on two lines"), "<blockquote><p>quoted <strong>text</strong> on two lines</p></blockquote>");
    }

    #[test]
    fn empty_input_renders_nothing() {
        assert_eq!(out(""), "");
        assert_eq!(out(" \n\t\n  "), "");
    }

    #[test]
    fn renders_rules_and_joins_paragraph_lines() {
        assert_eq!(out("a\nb\n\n---\n\n***"), "<p>a b</p><hr><hr>");
    }
}
