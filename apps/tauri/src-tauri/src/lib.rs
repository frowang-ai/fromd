use frowd_documents::filename::suggested_name;
mod document_links;
mod close_lifecycle;
mod updates;
use close_lifecycle::{CloseState, CloseEvent, CloseAction};
mod protocol_urls;
mod file_import_host;
mod resource_host;
mod pdf;
mod open_requests;
#[cfg(target_os = "macos")]
mod menu_macos;
#[cfg(any(target_os = "macos", test))]
mod menu_routing;
use frowd_documents::{Document, Metadata, Snapshot, Store, MAX_SESSION_BYTES};
use serde::Serialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, MutexGuard,
    },
};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

struct AppState {
    store: Mutex<Store>,
    file_import: Mutex<Option<frowd_documents::file_import::FileImport>>,
    close: Mutex<CloseState>,
}
fn lock<'a>(state: &'a State<'_, AppState>) -> Result<MutexGuard<'a, Store>, String> {
    state
        .store
        .lock()
        .map_err(|_| "文档服务已停止，请保留当前内容。".into())
}
// Keep SQLite work on the blocking pool. The coordinator still awaits every
// persistence acknowledgement before advancing its document operation.
async fn with_store<T: Send + 'static>(
    app: tauri::AppHandle,
    operation: impl FnOnce(&mut Store) -> Result<T, frowd_documents::StoreError> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut store = lock(&state)?;
        operation(&mut store).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn list_metadata(app: tauri::AppHandle) -> Result<Snapshot, String> {
    with_store(app, |store| store.snapshot()).await
}
#[tauri::command]
async fn search_documents(
    query: String,
    app: tauri::AppHandle,
) -> Result<Vec<frowd_documents::search::SearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let plan = lock(&state)?
            .prepare_search(&query)
            .map_err(|e| e.to_string())?;
        Ok(plan.finish())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn read_document(id: String, app: tauri::AppHandle) -> Result<Document, String> {
    with_store(app, move |store| store.read(&id)).await
}
#[tauri::command]
async fn create_document(
    markdown: Option<String>,
    title: Option<String>,
    app: tauri::AppHandle,
) -> Result<Snapshot, String> {
    with_store(app, move |store| store.create(
        markdown.as_deref().unwrap_or(""),
        title.as_deref().unwrap_or("未命名笔记"),
    )).await
}
#[tauri::command]
async fn update_document(
    id: String,
    markdown: String,
    revision: i64,
    app: tauri::AppHandle,
) -> Result<Metadata, String> {
    with_store(app, move |store| store.update(&id, &markdown, revision)).await
}
#[tauri::command]
async fn rename_document(id: String, title: String, app: tauri::AppHandle) -> Result<Snapshot, String> {
    with_store(app, move |store| store.rename(&id, &title)).await
}
#[tauri::command]
async fn set_view_state(id: String, view_state: Value, app: tauri::AppHandle) -> Result<(), String> {
    with_store(app, move |store| store.set_view(&id, view_state)).await
}
#[tauri::command]
async fn activate_document(id: String, app: tauri::AppHandle) -> Result<Snapshot, String> {
    with_store(app, move |store| store.activate(&id)).await
}
#[tauri::command]
async fn shelve_document(id: String, app: tauri::AppHandle) -> Result<Snapshot, String> {
    with_store(app, move |store| store.shelve(&id)).await
}
#[tauri::command]
async fn expand_all(app: tauri::AppHandle) -> Result<Snapshot, String> {
    with_store(app, |store| store.expand_all()).await
}
#[tauri::command]
async fn shelve_others(id: String, app: tauri::AppHandle) -> Result<Snapshot, String> {
    with_store(app, move |store| store.shelve_others(&id)).await
}
#[tauri::command]
async fn shelve_all(app: tauri::AppHandle) -> Result<Snapshot, String> {
    with_store(app, |store| store.shelve_all()).await
}
#[tauri::command]
async fn remove_document(
    id: String,
    decision: String,
    app: tauri::AppHandle,
) -> Result<Snapshot, String> {
    with_store(app, move |store| store.remove(&id, &decision)).await
}
#[tauri::command]
async fn undo_remove(app: tauri::AppHandle) -> Result<Snapshot, String> {
    with_store(app, |store| store.undo_remove()).await
}
#[tauri::command]
async fn reorder_documents(
    ids: Vec<String>,
    layout_revision: i64,
    app: tauri::AppHandle,
) -> Result<Snapshot, String> {
    with_store(app, move |store| store.reorder_visible(&ids, layout_revision)).await
}
#[tauri::command]
async fn checkpoint(app: tauri::AppHandle) -> Result<(), String> {
    with_store(app, |store| store.checkpoint()).await
}

#[derive(Serialize)]
struct FileResult {
    cancelled: bool,
    snapshot: Option<Snapshot>,
}
#[tauri::command]
async fn open_document(app: tauri::AppHandle) -> Result<FileResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let selected = app
            .dialog()
            .file()
            .add_filter("Markdown / 文本", &["md", "markdown", "txt"])
            .blocking_pick_file();
        let Some(selected) = selected else {
            return Ok(FileResult {
                cancelled: true,
                snapshot: None,
            });
        };
        let path = selected.into_path().map_err(|e| e.to_string())?;
        let state = app.state::<AppState>();
        let snapshot = lock(&state)?.open_file(&path).map_err(|e| e.to_string())?;
        Ok(FileResult {
            cancelled: false,
            snapshot: Some(snapshot),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn sync_document_file(
    id: String,
    expected_path: String,
    expected_revision: i64,
    app: tauri::AppHandle,
) -> Result<Snapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let result = lock(&state)?
            .sync_file(&id, &expected_path, expected_revision)
            .map_err(|e| e.to_string());
        result
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn save_document(
    id: String,
    save_as: bool,
    app: tauri::AppHandle,
) -> Result<FileResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let doc = lock(&state)?
            .snapshot()
            .map_err(|e| e.to_string())?
            .documents
            .into_iter()
            .find(|d| d.id == id)
            .ok_or_else(|| "笔记已经移除。".to_owned())?;
        let target = if save_as || doc.path.is_none() {
            let mut dialog = app
                .dialog()
                .file()
                .add_filter("Markdown", &["md"])
                .set_file_name(suggested_name(&doc.title));
            if let Some(path) = doc.path.as_ref().and_then(|p| Path::new(p).parent()) {
                dialog = dialog.set_directory(path);
            }
            let Some(selected) = dialog.blocking_save_file() else {
                return Ok(FileResult {
                    cancelled: true,
                    snapshot: None,
                });
            };
            Some(selected.into_path().map_err(|e| e.to_string())?)
        } else {
            None
        };
        let snapshot = lock(&state)?
            .save_file(&id, target.as_deref())
            .map_err(|e| e.to_string())?;
        Ok(FileResult {
            cancelled: false,
            snapshot: Some(snapshot),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn open_document_link(id: String, href: String, app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if resource_host::reveal_managed(&app, &state, &id, &href)? {
            return Ok(());
        }
        let doc = lock(&state)?
            .snapshot()
            .map_err(|e| e.to_string())?
            .documents
            .into_iter()
            .find(|d| d.id == id)
            .ok_or_else(|| "页面已经移除。".to_owned())?;
        document_links::open(&app, &href, doc.path.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}
fn transition_close(state: &AppState, event: CloseEvent) -> Result<CloseAction, String> {
    state.close.lock().map(|mut state| state.apply(event))
        .map_err(|_| "窗口关闭状态不可用，请保留当前内容。".into())
}
#[tauri::command]
fn ack_close_listener(window: tauri::WebviewWindow, state: State<'_, AppState>) -> Result<bool, String> {
    if window.label() != "main" { return Err("只能由主窗口确认关闭监听。".into()); }
    // Atomically claim a pending request through the IPC reply, not a second event.
    transition_close(&state, CloseEvent::ListenerReady { now: std::time::Instant::now() }).map(|action| action == CloseAction::RequestSave)
}
#[tauri::command]
fn close_ready(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    // The native action is chosen only after the renderer and store saved successfully.
    lock(&state)?.checkpoint().map_err(|e| e.to_string())?;
    let action = transition_close(&state, CloseEvent::Saved { macos: cfg!(target_os = "macos") })?;
    if action == CloseAction::Exit { app.exit(0); return Ok(()); }
    if !matches!(action, CloseAction::Hide | CloseAction::Close) { return Ok(()); }
    let result = app.get_webview_window("main").ok_or_else(|| "应用窗口已关闭。".to_owned())
        .and_then(|window| {
            if action == CloseAction::Hide { window.hide() } else { window.close() }
                .map_err(|e| e.to_string())
        });
    if result.is_err() { let _ = transition_close(&state, CloseEvent::Cancel); }
    result
}
#[tauri::command]
fn cancel_close(state: State<'_, AppState>) -> Result<(), String> {
    transition_close(&state, CloseEvent::Cancel).map(|_| ())
}
#[cfg(target_os = "macos")]
fn reopen_main(app: &tauri::AppHandle) -> tauri::Result<()> {
    let window = match app.get_webview_window("main") {
        Some(window) => window,
        None => {
            // Recover an unexpectedly destroyed window from the same platform config.
            let state = app.state::<AppState>();
            let _ = transition_close(&state, CloseEvent::ListenerDetached);
            let config = app.config().app.windows.iter().find(|config| config.label == "main")
                .expect("main window configuration is required");
            tauri::WebviewWindowBuilder::from_config(app, config)?.build()?
        }
    };
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}
fn profile(app: &tauri::App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if cfg!(debug_assertions) {
        if let Some(directory) = std::env::var_os("FROWANG_USER_DATA") {
            let path = PathBuf::from(directory);
            if !path.is_absolute() {
                return Err("FROWANG_USER_DATA must be absolute".into());
            }
            return Ok(path);
        }
    }
    Ok(app.path().app_data_dir()?)
}
/// The single-instance mutex is keyed by bundle identifier only. An isolated
/// debug profile must never hand its argv to (and exit for) another running
/// fromd, so the plugin is off there; that profile's own lock still applies.
#[cfg(windows)]
fn forwards_second_instance() -> bool {
    !(cfg!(debug_assertions) && std::env::var_os("FROWANG_USER_DATA").is_some())
}
pub fn run() {
    let builder = tauri::Builder::default();
    // Must be the first plugin: a second Windows process forwards argv and exits
    // before setup, so it never contends for profile.lock.
    #[cfg(windows)]
    let builder = if forwards_second_instance() {
        builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            open_requests::deliver_arguments(app, argv.into_iter().skip(1).map(Into::into), Some(PathBuf::from(cwd)));
        }))
    } else { builder };
    builder
        .manage(pdf::PdfState::default())
        .manage(open_requests::OpenState::default())
        .manage(updates::UpdateState::default())
        .register_uri_scheme_protocol("frowd-pdf", pdf::document_response)
        .register_asynchronous_uri_scheme_protocol("frowd-resource", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let label = ctx.webview_label().to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(resource_host::image_response(&app, request, &label))
            });
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let store = Store::open(&profile(app)?, MAX_SESSION_BYTES)?;
            app.manage(AppState {
                store: Mutex::new(store),
                file_import: Mutex::new(None),
                close: Mutex::new(CloseState::default()),
            });
            #[cfg(target_os = "macos")]
            menu_macos::install(app)?;
            // Windows "Open with" passes the file as argv; macOS uses RunEvent::Opened.
            #[cfg(windows)]
            {
                open_requests::deliver_arguments(app.handle(), std::env::args_os().skip(1), std::env::current_dir().ok());
                open_requests::install_drop_receiver(app);
            }
            app.state::<open_requests::OpenState>().mark_started();
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" { return; }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let _ = transition_close(&window.state::<AppState>(), CloseEvent::ListenerDetached);
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                let action = transition_close(&state, CloseEvent::Requested { exit: false, now: std::time::Instant::now() });
                if !matches!(action, Ok(CloseAction::Allow)) {
                    api.prevent_close();
                    if matches!(action, Ok(CloseAction::RequestSave)) {
                        #[cfg(windows)]
                        if window.is_minimized().unwrap_or(false) {
                            let _ = window.unminimize();
                        }
                        if window.emit("frowd:close-requested", ()).is_err() {
                            let _ = transition_close(&state, CloseEvent::Cancel);
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            updates::check_updates,
            updates::download_update,
            updates::install_update,
            updates::open_update_page,
            pdf::pdf_images,
            pdf::export_pdf,
            file_import_host::choose_document_import,
            file_import_host::prepare_document_import_resources,
            file_import_host::commit_document_import,
            resource_host::import_resources,
            resource_host::choose_resources,
            resource_host::reuse_resources,
            resource_host::copy_document_images,
            list_metadata,
            search_documents,
            sync_document_file,
            read_document,
            create_document,
            update_document,
            rename_document,
            set_view_state,
            activate_document,
            shelve_document,
            expand_all,
            shelve_others,
            shelve_all,
            remove_document,
            undo_remove,
            reorder_documents,
            open_document,
            open_requests::has_pending_open,
            open_requests::open_pending_documents,
            open_requests::claim_dropped_documents,
            save_document,
            checkpoint,
            ack_close_listener,
            close_ready,
            cancel_close,
            open_document_link
        ])
        .build(tauri::generate_context!())
        .expect("frowd startup failed; original profile preserved")
        .run(|app, event| {
            match event {
                tauri::RunEvent::ExitRequested { api, .. } => {
                    let state = app.state::<AppState>();
                    if let Some(window) = app.get_webview_window("main") {
                        let action = transition_close(&state, CloseEvent::Requested { exit: true, now: std::time::Instant::now() });
                        if matches!(action, Ok(CloseAction::Allow)) { return; }
                        api.prevent_exit();
                        if matches!(action, Ok(CloseAction::RequestSave)) {
                            #[cfg(windows)]
                            if window.is_minimized().unwrap_or(false) {
                                let _ = window.unminimize();
                            }
                            if window.emit("frowd:close-requested", ()).is_err() {
                                let _ = transition_close(&state, CloseEvent::Cancel);
                            }
                        }
                    } else if let Err(error) = lock(&state).and_then(|store| store.checkpoint().map_err(|e| e.to_string())) {
                        eprintln!("Exit checkpoint failed: {error}");
                        api.prevent_exit();
                    }
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { .. } => {
                    if let Err(error) = reopen_main(app) { eprintln!("Cannot reopen main window: {error}"); }
                }
                // Finder/Dock "Open With" (also at cold start, before setup:
                // then the request is only queued and claimed after boot).
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Opened { urls } => open_requests::deliver_urls(app, &urls),
                _ => {}
            }
        });
}
