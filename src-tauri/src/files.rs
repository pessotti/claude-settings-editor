use serde::{Deserialize, Serialize};
use serde_json::ser::{PrettyFormatter, Serializer};
use serde_json::{Map, Value};
use std::fs;
use std::io::{ErrorKind, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const ALLOWED_NAMES: [&str; 4] = ["settings.json", "settings.local.json", ".claude.json", "managed-settings.json"];
const BACKUPS_KEPT: usize = 20;

#[derive(Deserialize, Debug)]
pub struct Op {
    pub path: Vec<String>,
    // A separate flag, because JSON null is a value a key can be set to.
    #[serde(default)]
    pub remove: bool,
    #[serde(default)]
    pub value: Value,
}

pub struct Document {
    pub value: Value,
    pub raw: String,
    pub exists: bool,
}

pub fn check_path(path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !path.is_absolute() || !ALLOWED_NAMES.contains(&name) {
        return Err(format!("arquivo não permitido: {}", path.display()));
    }
    Ok(path)
}

pub fn read(path: &Path) -> Result<Document, String> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Ok(Document { value: Value::Object(Map::new()), raw: String::new(), exists: false })
        }
        Err(e) => return Err(format!("não foi possível ler {}: {e}", path.display())),
    };
    let value = if raw.trim().is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(&raw).map_err(|e| format!("JSON inválido em {}: {e}", path.display()))?
    };
    if !value.is_object() {
        return Err(format!("{} não contém um objeto JSON", path.display()));
    }
    Ok(Document { value, raw, exists: true })
}

pub fn apply_ops(root: &mut Value, ops: &[Op]) -> Result<(), String> {
    for op in ops {
        let Some((last, parents)) = op.path.split_last() else {
            return Err("operação sem caminho".to_string());
        };
        let not_object = |depth: usize| format!("{} não é um objeto no arquivo", op.path[..depth].join("."));
        if op.remove {
            let mut node = Some(&mut *root);
            for key in parents {
                node = node.and_then(|n| n.get_mut(key));
            }
            if let Some(map) = node.and_then(Value::as_object_mut) {
                // shift_remove keeps the order of the remaining keys.
                map.shift_remove(last);
            }
            continue;
        }
        let mut node = &mut *root;
        for (depth, key) in parents.iter().enumerate() {
            node = node
                .as_object_mut()
                .ok_or_else(|| not_object(depth))?
                .entry(key.clone())
                .or_insert_with(|| Value::Object(Map::new()));
        }
        node.as_object_mut()
            .ok_or_else(|| not_object(parents.len()))?
            .insert(last.clone(), op.value.clone());
    }
    Ok(())
}

fn detect_indent(raw: &str) -> String {
    raw.lines()
        .find_map(|line| {
            let indent: String = line.chars().take_while(|c| *c == ' ' || *c == '\t').collect();
            let indented = !indent.is_empty() && indent.len() < line.len();
            indented.then_some(indent)
        })
        .unwrap_or_else(|| "  ".to_string())
}

pub fn serialize(value: &Value, raw_before: &str) -> Result<String, String> {
    let indent = detect_indent(raw_before);
    let mut buf = Vec::new();
    let mut ser = Serializer::with_formatter(&mut buf, PrettyFormatter::with_indent(indent.as_bytes()));
    value.serialize(&mut ser).map_err(|e| e.to_string())?;
    let mut text = String::from_utf8(buf).map_err(|e| e.to_string())?;
    if raw_before.is_empty() || raw_before.ends_with('\n') {
        text.push('\n');
    }
    Ok(text)
}

pub fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    // Writing through the resolved path keeps a symlinked settings file a symlink.
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let dir = target.parent().ok_or("caminho sem pasta")?;
    fs::create_dir_all(dir).map_err(|e| format!("não foi possível criar {}: {e}", dir.display()))?;
    let name = target.file_name().and_then(|n| n.to_str()).ok_or("nome de arquivo inválido")?;
    let tmp = dir.join(format!(".{name}.tmp-{}", std::process::id()));
    let result = (|| {
        fs::write(&tmp, text)?;
        if let Ok(meta) = fs::metadata(&target) {
            fs::set_permissions(&tmp, meta.permissions())?;
        }
        fs::rename(&tmp, &target)
    })();
    result.map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("não foi possível gravar {}: {e}", target.display())
    })
}

pub fn backup(dir: &Path, path: &Path, raw: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let prefix: String = path
        .to_string_lossy()
        .trim_start_matches('/')
        .chars()
        .map(|c| if c == '/' { '_' } else { c })
        .collect();
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let file = dir.join(format!("{prefix}.{secs}.bak"));
    // 0600: ~/.claude.json can hold credentials.
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&file)
        .and_then(|mut f| f.write_all(raw.as_bytes()))
        .map_err(|e| format!("não foi possível criar o backup: {e}"))?;

    let mut old: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            name.starts_with(&format!("{prefix}.")) && name.ends_with(".bak")
        })
        .collect();
    old.sort();
    let excess = old.len().saturating_sub(BACKUPS_KEPT);
    for stale in &old[..excess] {
        let _ = fs::remove_file(stale);
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn op(path: &[&str], value: Option<Value>) -> Op {
        Op { path: path.iter().map(|s| s.to_string()).collect(), remove: value.is_none(), value: value.unwrap_or(Value::Null) }
    }

    #[test]
    fn applies_set_and_remove_keeping_order() {
        let mut root = json!({"a": 1, "b": {"x": true, "y": 2}, "c": "keep"});
        let ops = vec![
            op(&["b", "x"], None),
            op(&["sandbox", "network", "allowedDomains"], Some(json!(["github.com"]))),
            op(&["a"], Some(json!("changed"))),
            op(&["missing", "deep"], None),
            op(&["n"], Some(Value::Null)),
        ];
        apply_ops(&mut root, &ops).unwrap();
        assert_eq!(
            serde_json::to_string(&root).unwrap(),
            r#"{"a":"changed","b":{"y":2},"c":"keep","sandbox":{"network":{"allowedDomains":["github.com"]}},"n":null}"#
        );
    }

    #[test]
    fn refuses_to_descend_into_non_object() {
        let mut root = json!({"a": 1});
        assert!(apply_ops(&mut root, &[op(&["a", "b"], Some(json!(1)))]).is_err());
        assert_eq!(root, json!({"a": 1}));
    }

    #[test]
    fn keeps_indent_and_trailing_newline() {
        let value = json!({"a": {"b": 1}});
        assert_eq!(serialize(&value, "{\n    \"a\": 1\n}").unwrap(), "{\n    \"a\": {\n        \"b\": 1\n    }\n}");
        assert_eq!(serialize(&value, "{\n\t\"a\": 1\n}\n").unwrap(), "{\n\t\"a\": {\n\t\t\"b\": 1\n\t}\n}\n");
        assert_eq!(serialize(&json!({}), "").unwrap(), "{}\n");
    }

    #[test]
    fn rejects_other_files() {
        assert!(check_path("/Users/x/.claude/settings.json").is_ok());
        assert!(check_path("/Users/x/.claude.json").is_ok());
        assert!(check_path("/etc/hosts").is_err());
        assert!(check_path("settings.json").is_err());
    }

    #[test]
    fn writes_backs_up_and_prunes() {
        let dir = std::env::temp_dir().join(format!("cse-test-{}", std::process::id()));
        let file = dir.join("proj/.claude/settings.json");
        write_atomic(&file, "{}\n").unwrap();
        assert_eq!(read(&file).unwrap().raw, "{}\n");
        assert!(!read(&dir.join("nope/settings.json")).unwrap().exists);
        let saved = backup(&dir.join("backups"), &file, "{}\n").unwrap();
        assert_eq!(fs::read_to_string(saved).unwrap(), "{}\n");
        fs::remove_dir_all(&dir).unwrap();
    }
}
