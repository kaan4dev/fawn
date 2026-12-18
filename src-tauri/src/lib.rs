mod attach;
mod awake;
mod tasklog;
mod reminders;
mod procs;
mod convert;
mod data;
mod fs;
mod inbox;
mod git;
mod newproject;
mod notes;
mod pty;
mod quicklook;
mod remote;
mod search;
mod replace;
mod phonefs;
mod web;
mod claude;
mod history;
mod format;
mod secrets;
mod servers;
mod venv;
mod sessions;
mod chat;
mod commands;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::Emitter;

fn allowed_navigation(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "about" | "blob" | "data" => true,
        // The web preview iframe loads local dev servers; dev builds load the UI from Vite.
        "http" => matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]") | Some("tauri.localhost")),
        _ => false,
    }
}

/// Developer builds only: the folder the end-to-end self-test works in (FAWN_SELFTEST), see src/selftest.ts.
#[tauri::command]
fn selftest_dir() -> Option<String> {
    if !cfg!(debug_assertions) { return None; }
    std::env::var("FAWN_SELFTEST").ok().filter(|d| d.starts_with("/tmp/") || d.starts_with("/private/tmp/"))
}

/// Developer builds only: where the self-test writes what it saw.
#[tauri::command]
fn selftest_report(text: String) {
    if cfg!(debug_assertions) && selftest_dir().is_some() { let _ = std::fs::write("/tmp/fawn-selftest.json", text); }
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // The app window only ever shows Fawn itself. Any attempt to navigate it elsewhere
        // (a link, a form, a script in previewed content) is refused.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("navigation-guard")
                .on_navigation(|_, url| allowed_navigation(url))
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(pty::Ptys::default())
        .manage(awake::Awake::default())
        .manage(remote::Remote::default())
        // Custom menu: keeps Edit (copy/paste needs it in a webview) but drops the
        // default Cmd+W "Close Window" so Cmd+W can close a terminal tab instead.
        .menu(|app| {
            Menu::with_items(
                app,
                &[
                    &Submenu::with_items(
                        app,
                        "Fawn",
                        true,
                        &[
                            &PredefinedMenuItem::about(app, None, None)?,
                            &PredefinedMenuItem::separator(app)?,
                            &MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?,
                            &MenuItem::with_id(app, "check-updates", "Check for Updates…", true, None::<&str>)?,
                            &PredefinedMenuItem::separator(app)?,
                            &PredefinedMenuItem::hide(app, None)?,
                            &PredefinedMenuItem::hide_others(app, None)?,
                            &PredefinedMenuItem::separator(app)?,
                            &MenuItem::with_id(app, "quit", "Quit Fawn", true, Some("CmdOrCtrl+Q"))?,
                        ],
                    )?,
                    &Submenu::with_items(
                        app,
                        "Edit",
                        true,
                        &[
                            &PredefinedMenuItem::undo(app, None)?,
                            &PredefinedMenuItem::redo(app, None)?,
                            &PredefinedMenuItem::separator(app)?,
                            &PredefinedMenuItem::cut(app, None)?,
                            &PredefinedMenuItem::copy(app, None)?,
                            &PredefinedMenuItem::paste(app, None)?,
                            &PredefinedMenuItem::select_all(app, None)?,
                        ],
                    )?,
                    &Submenu::with_items(
                        app,
                        "Window",
                        true,
                        &[
                            &PredefinedMenuItem::minimize(app, None)?,
                            &PredefinedMenuItem::fullscreen(app, None)?,
                        ],
                    )?,
                ],
            )
        })
        .on_menu_event(|app, e| {
            // The webview decides what to do (e.g. it asks before quitting with running terminals).
            match e.id().as_ref() {
                "quit" => { let _ = app.emit("quit-requested", ()); }
                "settings" => { let _ = app.emit("open-settings", ()); }
                "check-updates" => { let _ = app.emit("check-updates", ()); }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_kill_all,
            pty::pty_info,
            fs::home_dir,
            fs::list_dir,
            phonefs::phone_list,
            phonefs::phone_read,
            web::frame_check,
            web::open_web_window,
            git::git_run,
            claude::claude_edit,
            claude::claude_edit_cancel,
            history::history_snapshot,
            history::history_list,
            history::history_read,
            format::format_file,
            format::format_which,
            fs::read_text,
            fs::open_external,
            fs::reveal_in_finder,
            fs::list_files,
            fs::open_url,
            fs::paths_exist,
            fs::file_stamp,
            fs::change_extension,
            fs::read_bytes,
            fs::write_bytes,
            fs::read_note,
            fs::write_note,
            fs::write_state,
            fs::read_state,
            attach::clipboard_read,
            attach::export_path,
            attach::clipboard_write,
            attach::clipboard_image,
            attach::files_changed_since,
            attach::send_imessage,
            newproject::project_create,
            data::data_query,
            data::data_table_name,
            convert::unique_path,
            convert::native_targets,
            convert::convert_native,
            notes::apple_notes_sync,
            reminders::reminders,
            procs::processes,
            venv::venv_path,
            procs::process_stop,
            attach::keep_attachment,
            quicklook::quicklook,
            remote::remote_start,
            remote::remote_stop,
            remote::remote_info,
            remote::remote_reset,
            remote::remote_set_pin,
            remote::remote_respond,
            search::search_files,
            search::search_chats,
            secrets::secret_set,
            secrets::secret_delete,
            quicklook::archive_list,
            quicklook::rich_html,
            quicklook::plist_text,
            servers::listening_servers,
            servers::stop_server,
            sessions::agent_sessions,
            chat::chat_source,
            chat::claude_session_id,
            chat::claude_status,
            commands::claude_commands,
            selftest_dir,
            selftest_report,
            chat::chat_read,
            sessions::agent_turn,
            sessions::agent_idle,
            sessions::agent_reply,
            search::find_in_project,
            inbox::open_inbox_take,
            awake::awake_start,
            awake::awake_stop,
            awake::awake_status,
            tasklog::task_log_add,
            tasklog::task_log_list,
            tasklog::task_log_table,
            sessions::valid_session_id,
            git::git_status,
            git::git_diff,
            git::git_head_text,
            replace::find_in_files,
            replace::replace_in_files,
            git::git_changes,
            git::git_stage,
            git::git_discard,
            git::git_commit,
            git::git_push,
            git::git_summary,
            quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
