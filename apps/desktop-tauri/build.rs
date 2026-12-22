fn main() {
    // 为唯一 IPC 命令 take_launch_token 生成最小应用 ACL（allow-take-launch-token），
    // 配合 capabilities/default.json 的 remote 回环来源，仅允许本机 /app 页面取一次令牌。
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["take_launch_token"])),
    )
    .expect("failed to run tauri-build");
}
