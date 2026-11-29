//! The macOS menu bar. Replaces Tauri's default so that ⌘W closes a tab (not the window) and
//! File has New Tab / Open / Close Tab. Custom items are sent to the frontend as "menu" events.

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Runtime};

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let item = |id: &str, text: &str, accel: Option<&str>| MenuItem::with_id(app, id, text, true, accel);
    let sep = || PredefinedMenuItem::separator(app);

    let app_menu = Submenu::with_items(
        app,
        "Anagnost",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Anagnost"), None)?,
            &sep()?,
            &item("settings", "Settings…", Some("CmdOrCtrl+,"))?,
            &item("check_updates", "Check for Updates…", None::<&str>)?,
            &sep()?,
            &PredefinedMenuItem::services(app, None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep()?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &item("new_tab", "New Tab", Some("CmdOrCtrl+T"))?,
            &item("open", "Open…", Some("CmdOrCtrl+O"))?,
            &item("duplicate_tab", "Open in New Tab", Some("CmdOrCtrl+Shift+D"))?,
            &sep()?,
            &item("close_tab", "Close Tab", Some("CmdOrCtrl+W"))?,
            &PredefinedMenuItem::close_window(app, Some("Close Window"))?,
        ],
    )?;
    // Edit keeps the standard items, so copy, paste and undo work in text fields.
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &item("next_tab", "Show Next Tab", Some("Ctrl+Tab"))?,
            &item("prev_tab", "Show Previous Tab", Some("Ctrl+Shift+Tab"))?,
            &sep()?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[&PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::maximize(app, None)?],
    )?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &window])
}

/// Forward a custom menu item to the frontend, which owns tabs and dialogs.
pub fn forward<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let _ = app.emit("menu", id.to_string());
}
