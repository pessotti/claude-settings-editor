use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const REFERENCE_URL: &str = "https://code.claude.com/docs/en/settings-reference.md";
const CACHE_FILE: &str = "settings-reference.md";
const CACHE_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
// A page that parses to fewer keys than this is treated as broken and never replaces the cache.
const MIN_SETTINGS: usize = 50;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct EnumOption {
    pub value: Value,
    pub desc: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Setting {
    pub key: String,
    pub section: String,
    pub summary: String,
    pub scope: String,
    pub scope_note: String,
    pub type_text: String,
    pub default_text: String,
    pub default_value: Option<Value>,
    pub overrides: String,
    pub kind: String,
    pub options: Vec<EnumOption>,
    pub body: String,
    pub status: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Section {
    pub name: String,
    pub intro: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Reference {
    pub sections: Vec<Section>,
    pub settings: Vec<Setting>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Loaded {
    #[serde(flatten)]
    pub reference: Reference,
    pub source: &'static str,
    pub fetched_at: u64,
    pub warning: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Meta {
    Scope,
    Type,
    Default,
    Overrides,
}

#[derive(Clone, Copy, PartialEq)]
enum Literals {
    None,
    Bullets,
    Inline,
}

#[derive(Default)]
struct Draft {
    key: String,
    section: String,
    scope: String,
    type_text: String,
    default_text: String,
    overrides: String,
    body: Vec<String>,
}

pub fn fetch() -> Result<String, String> {
    let out = Command::new("/usr/bin/curl")
        .args(["-fsSL", "--max-time", "20", "--proto", "=https", REFERENCE_URL])
        .output()
        .map_err(|e| format!("não foi possível executar curl: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "download da referência falhou: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    String::from_utf8(out.stdout).map_err(|_| "a referência não é UTF-8 válido".to_string())
}

pub fn load(dir: &Path, refresh: bool) -> Result<Loaded, String> {
    let cache = dir.join(CACHE_FILE);
    let modified = fs::metadata(&cache).and_then(|m| m.modified()).ok();
    let stale = match modified {
        Some(time) => time.elapsed().map(|age| age > CACHE_MAX_AGE).unwrap_or(true),
        None => true,
    };
    let mut warning = None;
    if refresh || stale {
        match fetch() {
            Ok(md) => {
                let reference = parse(&md);
                if reference.settings.len() >= MIN_SETTINGS {
                    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                    fs::write(&cache, &md).map_err(|e| e.to_string())?;
                    return Ok(Loaded { reference, source: "rede", fetched_at: epoch(SystemTime::now()), warning: None });
                }
                warning = Some("a página de referência veio em formato inesperado".to_string());
            }
            Err(e) => warning = Some(e),
        }
    }
    let md = fs::read_to_string(&cache)
        .map_err(|_| warning.clone().unwrap_or_else(|| "sem cache da referência".to_string()))?;
    Ok(Loaded {
        reference: parse(&md),
        source: "cache",
        fetched_at: modified.map(epoch).unwrap_or(0),
        warning,
    })
}

fn epoch(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn parse(md: &str) -> Reference {
    let mut summaries: HashMap<String, (String, String)> = HashMap::new();
    let mut sections: Vec<Section> = Vec::new();
    let mut settings: Vec<Setting> = Vec::new();
    let mut section = String::new();
    let mut intro: Vec<String> = Vec::new();
    let mut in_index = false;
    let mut in_code = false;
    let mut cur: Option<Draft> = None;
    let mut meta: Option<Meta> = None;

    for line in md.lines() {
        let fence = line.trim_start().starts_with("```");
        if !fence && !in_code {
            if let Some(name) = line.strip_prefix("## ") {
                flush(&mut cur, &summaries, &mut settings);
                close_section(&section, &mut intro, &mut sections);
                in_index = name == "Settings index";
                section = if in_index || name == "See also" { String::new() } else { name.trim().to_string() };
                meta = None;
                continue;
            }
            if let Some(title) = line.strip_prefix("### ") {
                flush(&mut cur, &summaries, &mut settings);
                close_section(&section, &mut intro, &mut sections);
                meta = None;
                if let (Some(key), false) = (backticked(title), section.is_empty()) {
                    cur = Some(Draft { key, section: section.clone(), ..Draft::default() });
                }
                continue;
            }
            if in_index {
                if let Some((key, desc, scope)) = index_row(line) {
                    summaries.insert(key, (desc, scope));
                }
                continue;
            }
        }
        if fence {
            in_code = !in_code;
        }
        let Some(draft) = cur.as_mut() else {
            if !section.is_empty() && !sections.iter().any(|s| s.name == section) {
                intro.push(line.to_string());
            }
            continue;
        };
        if !in_code && !fence {
            let fields = [
                ("* **Scope**: ", Meta::Scope),
                ("* **Type**: ", Meta::Type),
                ("* **Default**: ", Meta::Default),
                ("* **Per-session overrides**: ", Meta::Overrides),
            ];
            if let Some((rest, which)) = fields.iter().find_map(|(p, m)| line.strip_prefix(p).map(|r| (r, *m))) {
                *field(draft, which) = rest.to_string();
                meta = Some(which);
                continue;
            }
            if let (Some(which), Some(rest)) = (meta, line.strip_prefix("  ")) {
                if !rest.trim().is_empty() {
                    let target = field(draft, which);
                    target.push('\n');
                    target.push_str(rest);
                    continue;
                }
            }
        }
        meta = None;
        draft.body.push(line.to_string());
    }
    flush(&mut cur, &summaries, &mut settings);
    close_section(&section, &mut intro, &mut sections);
    Reference { sections, settings }
}

fn field(draft: &mut Draft, which: Meta) -> &mut String {
    match which {
        Meta::Scope => &mut draft.scope,
        Meta::Type => &mut draft.type_text,
        Meta::Default => &mut draft.default_text,
        Meta::Overrides => &mut draft.overrides,
    }
}

fn close_section(name: &str, intro: &mut Vec<String>, sections: &mut Vec<Section>) {
    if !name.is_empty() && !sections.iter().any(|s| s.name == name) {
        sections.push(Section { name: name.to_string(), intro: intro.join("\n").trim().to_string() });
    }
    intro.clear();
}

fn flush(cur: &mut Option<Draft>, summaries: &HashMap<String, (String, String)>, out: &mut Vec<Setting>) {
    let Some(draft) = cur.take() else { return };
    let first = draft.type_text.lines().next().unwrap_or("");
    let (mut kind, source) = classify(first);
    let options = match source {
        Literals::Bullets => bullet_options(&draft.type_text),
        Literals::Inline => inline_options(first),
        Literals::None => Vec::new(),
    };
    if kind == "enum" && options.is_empty() {
        kind = "string";
    }
    let body = draft.body.join("\n").trim().to_string();
    let (summary, index_scope) = summaries
        .get(&draft.key)
        .cloned()
        .unwrap_or_else(|| (body.split("\n\n").next().unwrap_or("").to_string(), String::new()));
    // Removed keys have no Scope/Type/Default bullets; the index table still gives their scope.
    let status = ["Removed", "Deprecated"].into_iter().find(|s| summary.starts_with(s)).unwrap_or("");
    out.push(Setting {
        scope: backticked(&draft.scope).unwrap_or(index_scope),
        status: status.to_lowercase(),
        default_value: leading_literal(&draft.default_text),
        key: draft.key,
        section: draft.section,
        summary,
        scope_note: draft.scope,
        type_text: draft.type_text,
        default_text: draft.default_text,
        overrides: draft.overrides,
        kind: kind.to_string(),
        options,
        body,
    });
}

fn classify(first: &str) -> (&'static str, Literals) {
    let l = first.trim().to_lowercase();
    if l.starts_with("boolean") {
        return ("boolean", Literals::Bullets);
    }
    if l.starts_with("the string") {
        // An entry such as "the string `"skills"` in the [parent] array" is edited through its parent.
        return if l.contains(" in the ") { ("none", Literals::None) } else { ("enum", Literals::Inline) };
    }
    if l.starts_with("string") {
        if l.contains("or array") {
            return ("json", Literals::None);
        }
        if l.starts_with("string, one of:") {
            return ("enum", Literals::Bullets);
        }
        if l.starts_with("string, one of `") || l.starts_with("string, `") {
            return ("enum", Literals::Inline);
        }
        if l.starts_with("string, one of") {
            return ("string", Literals::Inline);
        }
        if l.contains("the text of") {
            return ("text", Literals::None);
        }
        return ("string", Literals::None);
    }
    if l.starts_with("number") || l.starts_with("integer") {
        return ("number", Literals::None);
    }
    if l.starts_with("array") && !l.contains("object") {
        return ("stringArray", Literals::Bullets);
    }
    ("json", Literals::None)
}

fn backticked(text: &str) -> Option<String> {
    let start = text.find('`')? + 1;
    let end = text[start..].find('`')? + start;
    Some(text[start..end].to_string())
}

fn leading_literal(text: &str) -> Option<Value> {
    let rest = text.trim_start().strip_prefix('`')?;
    serde_json::from_str(&rest[..rest.find('`')?]).ok()
}

fn bullet_options(type_text: &str) -> Vec<EnumOption> {
    type_text
        .lines()
        .skip(1)
        .filter_map(|line| {
            let rest = line.strip_prefix("* `")?;
            let end = rest.find('`')?;
            let value = serde_json::from_str(&rest[..end]).ok()?;
            let desc = rest[end + 1..].trim_start_matches(':').trim().to_string();
            Some(EnumOption { value, desc })
        })
        .collect()
}

fn inline_options(first: &str) -> Vec<EnumOption> {
    let cut = [first.find(". "), first.find(';')].into_iter().flatten().min().unwrap_or(first.len());
    let mut options: Vec<EnumOption> = Vec::new();
    for (i, part) in first[..cut].split('`').enumerate() {
        if i % 2 == 0 {
            continue;
        }
        if let Ok(value @ Value::String(_)) = serde_json::from_str::<Value>(part) {
            if !options.iter().any(|o| o.value == value) {
                options.push(EnumOption { value, desc: String::new() });
            }
        }
    }
    options
}

fn index_row(line: &str) -> Option<(String, String, String)> {
    let row = line.strip_prefix("| [`")?;
    let key = row[..row.find('`')?].to_string();
    let cells: Vec<&str> = line.trim().trim_matches('|').split(" | ").collect();
    if cells.len() < 4 {
        return None;
    }
    let desc = cells[1..cells.len() - 2].join(" | ").trim().to_string();
    Some((key, desc, cells[cells.len() - 1].trim().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SAMPLE: &str = r#"# All settings

## Settings index

| Key | Description | Topic | Scope |
| :- | :- | :- | :- |
| [`alpha.mode`](#alpha-mode) | Pick a mode | First topic | Any file |
| [`betaList`](#betalist) | List things | First topic | Managed |

## First topic

Intro text.

### `alpha.mode`

Long description.

* **Scope**: [`Any file`](#scopes). Extra note
* **Type**: string, one of:
  * `"fast"`: goes fast
  * `"slow"`: goes slow
    * nested detail
* **Default**: `"fast"`

```json settings.json
{
  "alpha": { "mode": "slow" }
}
```

Trailing paragraph.

### `betaList`

* **Scope**: [`Managed`](#scopes)
* **Type**: array of strings
* **Default**: unset, so nothing happens

### `gamma`

* **Scope**: [`User or managed`](#scopes)
* **Type**: Boolean
  * `true`: on
  * `false`: off
* **Default**: `false`
* **Per-session overrides**: `--gamma`

## See also

### Not a key
"#;

    #[test]
    fn parses_sample() {
        let reference = parse(SAMPLE);
        assert_eq!(reference.sections.len(), 1);
        assert_eq!(reference.sections[0].intro, "Intro text.");
        assert_eq!(reference.settings.len(), 3);

        let alpha = &reference.settings[0];
        assert_eq!(alpha.key, "alpha.mode");
        assert_eq!(alpha.summary, "Pick a mode");
        assert_eq!(alpha.scope, "Any file");
        assert_eq!(alpha.kind, "enum");
        assert_eq!(alpha.options.len(), 2);
        assert_eq!(alpha.options[1], EnumOption { value: json!("slow"), desc: "goes slow".into() });
        assert_eq!(alpha.default_value, Some(json!("fast")));
        assert!(alpha.body.starts_with("Long description."));
        assert!(alpha.body.contains("\"mode\": \"slow\""));
        assert!(alpha.body.ends_with("Trailing paragraph."));
        assert!(!alpha.body.contains("**Type**"));

        let beta = &reference.settings[1];
        assert_eq!(beta.kind, "stringArray");
        assert_eq!(beta.default_value, None);
        assert_eq!(beta.scope, "Managed");

        let gamma = &reference.settings[2];
        assert_eq!(gamma.kind, "boolean");
        assert_eq!(gamma.default_value, Some(json!(false)));
        assert_eq!(gamma.overrides, "`--gamma`");
        assert_eq!(gamma.options[0].desc, "on");
    }

    #[test]
    fn classifies_type_lines() {
        let kind = |s: &str| classify(s).0;
        assert_eq!(kind("Boolean; only the JSON Boolean `true` takes effect"), "boolean");
        assert_eq!(kind("the string `\"disable\"`"), "enum");
        assert_eq!(kind("the string `\"skills\"` in the [`x`](#x) array"), "none");
        assert_eq!(kind("string, one UUID, or array of strings, several UUIDs"), "json");
        assert_eq!(kind("string, a shell command line"), "string");
        assert_eq!(kind("number of days, a whole number, minimum `1`"), "number");
        assert_eq!(kind("integer, milliseconds, minimum `1000`"), "number");
        assert_eq!(kind("array of permission rule strings"), "stringArray");
        assert_eq!(kind("array of objects, each with `path`"), "json");
        assert_eq!(kind("object mapping variable names to string values"), "json");
        assert_eq!(kind("`true` to lock all of them, or an array"), "json");
        let inline = inline_options("string, one of `\"60s\"`, `\"5m\"`, or `\"never\"`. A `\"x\"` value");
        assert_eq!(inline.iter().map(|o| o.value.clone()).collect::<Vec<_>>(), vec![json!("60s"), json!("5m"), json!("never")]);
    }

    // Run with: REFERENCE_MD=/path/to/settings-reference.md cargo test -- --ignored --nocapture
    #[test]
    #[ignore]
    fn parses_real_reference() {
        let path = std::env::var("REFERENCE_MD").expect("REFERENCE_MD");
        let md = fs::read_to_string(path).unwrap();
        let reference = parse(&md);
        let mut kinds: HashMap<&str, usize> = HashMap::new();
        for s in &reference.settings {
            *kinds.entry(s.kind.as_str()).or_default() += 1;
            assert!(!s.scope.is_empty(), "{} sem scope", s.key);
            assert!(!s.type_text.is_empty() || s.status == "removed", "{} sem type", s.key);
            assert!(!s.default_text.is_empty() || s.status == "removed", "{} sem default", s.key);
            assert!(!s.summary.is_empty(), "{} sem summary", s.key);
        }
        println!("settings={} sections={} kinds={:?}", reference.settings.len(), reference.sections.len(), kinds);
        let typed = reference.settings.iter().filter(|s| !s.type_text.is_empty()).count();
        assert_eq!(typed, md.lines().filter(|l| l.starts_with("* **Type**: ")).count());
        assert_eq!(reference.settings.len(), md.lines().filter(|l| l.starts_with("| [`")).count());
    }
}
