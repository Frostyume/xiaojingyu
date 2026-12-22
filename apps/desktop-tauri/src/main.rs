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

/// 唯一 IPC 命令：把启动器经私有管道交来的令牌一次性交给 /app/host-bridge.js。
#[tauri::command]
fn take_launch_token(state: State<'_, AppState>) -> Option<String> {
    state.bridge.take_token()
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
    let quit = MenuItem::with_id(app, "quit", "退出小鲸鱼", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &quit])?;
    let mut tray = TrayIconBuilder::with_id("xiaojingyu-tray")
        .tooltip("小鲸鱼")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "hide" => hide_main(app),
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
        .invoke_handler(tauri::generate_handler![take_launch_token])
        .setup(|app| {
            let bridge = BridgeHandle::launch()?;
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
