fn main() {
    // 为三个应用 IPC 命令生成最小 ACL（allow-take-launch-token / allow-open-snowluma-webui / allow-window-control），
    // 配合 capabilities/default.json 的 remote 回环来源，仅允许本机 /app 页面调用。
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new()
                .commands(&["take_launch_token", "open_snowluma_webui", "window_control"]),
        ),
    )
    .expect("failed to run tauri-build");
}
