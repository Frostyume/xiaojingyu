mod bridge;

use bridge::BridgeHandle;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

struct AppState {
    bridge: Arc<BridgeHandle>,
}

fn is_trusted_main_window(window: &tauri::WebviewWindow, port: u16) -> bool {
    if window.label() != "main" {
        return false;
    }
    window.url().map(|url| {
        url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port() == Some(port)
    }).unwrap_or(false)
}

/// 把当前有效启动令牌交给 /app/host-bridge.js（仅本机回环主窗口可读，刷新后可重复获取）。
#[tauri::command]
fn take_launch_token(window: tauri::WebviewWindow, state: State<'_, AppState>) -> Option<String> {
    if !is_trusted_main_window(&window, state.bridge.port()) {
        return None;
    }
    state.bridge.take_token()
}

#[tauri::command]
fn window_control(window: tauri::WebviewWindow, state: State<'_, AppState>, action: String) -> Result<bool, String> {
    if !is_trusted_main_window(&window, state.bridge.port()) {
        return Err("未授权的窗口来源".into());
    }
    match action.as_str() {
        "drag" => window.start_dragging().map(|_| true).map_err(|e| e.to_string()),
        "minimize" => window.minimize().map(|_| true).map_err(|e| e.to_string()),
        "toggle-maximize" => {
            if window.is_maximized().map_err(|e| e.to_string())? {
                window.unmaximize().map_err(|e| e.to_string())?;
            } else {
                window.maximize().map_err(|e| e.to_string())?;
            }
            window.is_maximized().map_err(|e| e.to_string())
        }
        "is-maximized" => window.is_maximized().map_err(|e| e.to_string()),
        "hide" => window.hide().map(|_| true).map_err(|e| e.to_string()),
        _ => Err("不支持的窗口操作".into()),
    }
}

#[cfg(windows)]
fn show_fatal_dialog(title: &str, body: &str) {
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: *mut c_void, text: *const u16, caption: *const u16, utype: u32) -> i32;
    }

    const MB_OK: u32 = 0x0000_0000;
    const MB_ICONERROR: u32 = 0x0000_0010;
    let wide = |s: &str| -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide(body).as_ptr(),
            wide(title).as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(not(windows))]
fn show_fatal_dialog(title: &str, body: &str) {
    eprintln!("{title}\n{body}");
}

fn validate_snowluma_url(raw: &str) -> Result<tauri::Url, String> {
    if !raw.starts_with("http://127.0.0.1:") {
        return Err("仅允许本机回环 http://127.0.0.1:<port>".into());
    }
    let url: tauri::Url = raw.parse().map_err(|_| "SnowLuma WebUI 地址无效".to_string())?;
    let ok = url.scheme() == "http" && url.host_str() == Some("127.0.0.1")
        && url.username().is_empty() && url.password().is_none()
        && matches!(url.port(), Some(1..=65535)) && matches!(url.path(), "/" | "")
        && url.query().is_none() && url.fragment().is_none();
    if !ok { return Err("仅允许本机回环 http://127.0.0.1:<port>".into()); }
    Ok(url)
}

fn open_snowluma_window(app: &AppHandle, raw_url: Option<String>) -> Result<String, String> {
    let raw = raw_url.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or("http://127.0.0.1:5099");
    let url = validate_snowluma_url(raw)?;
    if let Some(win) = app.get_webview_window("snowluma") {
        win.navigate(url.clone()).map_err(|e| e.to_string())?;
        let _ = win.unminimize(); let _ = win.show(); let _ = win.set_focus();
        return Ok(url.to_string());
    }
    tauri::WebviewWindowBuilder::new(app, "snowluma", tauri::WebviewUrl::External(url.clone()))
        .title("SnowLuma · QQ 网关").inner_size(1100.0, 760.0).min_inner_size(720.0, 520.0).center()
        .build().map_err(|e| e.to_string())?;
    Ok(url.to_string())
}

#[tauri::command]
async fn open_snowluma_webui(app: AppHandle, url: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || open_snowluma_window(&app, url))
        .await
        .map_err(|e| e.to_string())?
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn hide_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

fn toggle_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        } else {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn shutdown_bridge(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.bridge.shutdown();
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示小鲸鱼", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
    let snowluma = MenuItem::with_id(app, "snowluma", "打开 QQ 网关 (SnowLuma)", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出小鲸鱼", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &snowluma, &quit])?;
    let mut tray = TrayIconBuilder::with_id("xiaojingyu-tray")
        .tooltip("小鲸鱼")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "hide" => hide_main(app),
            "snowluma" => {
                let handle = app.clone();
                std::thread::spawn(move || { let _ = open_snowluma_window(&handle, None); });
            }
            "quit" => {
                shutdown_bridge(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    } else if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")) {
        tray = tray.icon(icon);
    }
    let _ = tray.build(app)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![take_launch_token, open_snowluma_webui, window_control])
        .setup(|app| {
            let bridge = match BridgeHandle::launch() {
                Ok(handle) => handle,
                Err(msg) => {
                    let body = format!(
                        "{msg}\n\n建议排查：\n1. 确认没有其它小鲸鱼实例正在运行，稍后重试。\n2. 查看配置目录下 state/bridge.log 与 state/bridge-last-error.json 了解详细原因。\n3. 若此前异常关机或刚升级系统，可直接重试，旧锁会自动清理。"
                    );
                    eprintln!("[xiaojingyu] 启动失败：{body}");
                    show_fatal_dialog("小鲸鱼启动失败", &body);
                    std::process::exit(1);
                }
            };
            eprintln!(
                "[xiaojingyu] 独立工作台已就绪 127.0.0.1:{}（reused={}）",
                bridge.port(),
                bridge.reused()
            );
            let target: tauri::Url = bridge.url().parse()?;
            let window = app
                .get_webview_window("main")
                .ok_or("未找到主窗口 main，无法导航到本机工作台")?;
            window.navigate(target)?;
            app.manage(AppState {
                bridge: Arc::new(bridge),
            });

            // 全局快捷键：优先 Alt+Space，被占用则回退 Ctrl+Alt+Space；均被占用时仅告警不崩溃。
            let mut bound = None;
            for key in ["Alt+Space", "Ctrl+Alt+Space"] {
                if let Ok(shortcut) = key.parse::<Shortcut>() {
                    if app.global_shortcut().on_shortcut(shortcut, |app, _shortcut, event| {
                        if event.state == ShortcutState::Pressed {
                            toggle_main(app);
                        }
                    }).is_ok() {
                        bound = Some(key);
                        break;
                    }
                }
            }
            if let Some(key) = bound {
                eprintln!("[xiaojingyu] 全局快捷键已绑定：{key}");
            } else {
                eprintln!("[xiaojingyu] 全局快捷键已被占用，跳过注册（仍可通过系统托盘显隐）");
            }

            build_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // 关闭按钮只隐藏到托盘，保持与启动器的连接；退出只走托盘「退出小鲸鱼」。
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build 小鲸鱼 desktop shell")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                shutdown_bridge(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::validate_snowluma_url;

    #[test]
    fn validate_snowluma_url_accepts_loopback_root() {
        for raw in ["http://127.0.0.1:5099", "http://127.0.0.1:5099/"] {
            let parsed = validate_snowluma_url(raw)
                .unwrap_or_else(|err| panic!("expected {raw} to be accepted, got: {err}"));
            assert_eq!(parsed.scheme(), "http");
            assert_eq!(parsed.host_str(), Some("127.0.0.1"));
            assert_eq!(parsed.port(), Some(5099));
        }
    }

    #[test]
    fn validate_snowluma_url_rejects_non_loopback_or_extra_components() {
        let rejected = [
            "https://127.0.0.1:5099",
            "http://localhost:5099",
            "http://192.168.1.1:5099",
            "http://example.com:5099",
            "http://127.0.0.1:5099/admin",
            "http://127.0.0.1:5099/?a=1",
            "http://127.0.0.1:5099/#x",
            "http://user@127.0.0.1:5099/",
            "http://127.0.0.1:0/",
        ];
        for raw in rejected {
            assert!(
                validate_snowluma_url(raw).is_err(),
                "expected {raw} to be rejected"
            );
        }
        let with_creds = format!("{}{}127.0.0.1:5099/", "http://", "u:p@");
        assert!(
            validate_snowluma_url(&with_creds).is_err(),
            "expected credentialed url to be rejected"
        );
    }
}
