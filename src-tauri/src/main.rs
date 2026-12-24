#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod reference;

use serde::Serialize;
use serde_json::Value;
use std::process::Command;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Paths {
    home: String,
    user: String,
    global_config: String,
}

#[derive(Serialize)]
struct ReadResult {
    exists: bool,
    value: Value,
}

#[derive(Serialize)]
struct SaveResult {
    value: Value,
    backup: Option<String>,
}

#[tauri::command]
async fn load_reference(app: AppHandle, refresh: bool) -> Result<reference::Loaded, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || reference::load(&dir, refresh))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn default_paths(app: AppHandle) -> Result<Paths, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    Ok(Paths {
        user: home.join(".claude/settings.json").to_string_lossy().into_owned(),
        global_config: home.join(".claude.json").to_string_lossy().into_owned(),
        home: home.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
async fn read_settings(path: String) -> Result<ReadResult, String> {
    let doc = files::read(&files::check_path(&path)?)?;
    Ok(ReadResult { exists: doc.exists, value: doc.value })
}

// Ops are applied to a fresh read of the file, so keys changed elsewhere since the app loaded it survive.
#[tauri::command]
async fn save_settings(app: AppHandle, path: String, ops: Vec<files::Op>) -> Result<SaveResult, String> {
    let path = files::check_path(&path)?;
    let mut doc = files::read(&path)?;
    files::apply_ops(&mut doc.value, &ops)?;
    let text = files::serialize(&doc.value, &doc.raw)?;
    let backup = if doc.exists {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("backups");
        Some(files::backup(&dir, &path, &doc.raw)?.to_string_lossy().into_owned())
    } else {
        None
    };
    files::write_atomic(&path, &text)?;
    Ok(SaveResult { value: doc.value, backup })
}

#[tauri::command]
async fn pick_project_dir(app: AppHandle) -> Result<Option<String>, String> {
    let picked = app.dialog().file().set_title("Pasta do projeto").blocking_pick_folder();
    match picked {
        Some(dir) => Ok(Some(dir.into_path().map_err(|e| e.to_string())?.to_string_lossy().into_owned())),
        None => Ok(None),
    }
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("apenas links https são abertos".to_string());
    }
    Command::new("/usr/bin/open").arg(&url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            load_reference,
            default_paths,
            read_settings,
            save_settings,
            pick_project_dir,
            open_url
        ])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o aplicativo");
}
