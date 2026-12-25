//! 极薄桥接：经私有 stdin/stdout 管道拉起 `standalone-launcher.mjs --json-handshake`，
//! 只负责守护子进程生命周期与一次性令牌交接（令牌绝不出现在命令行参数或 URL 中）。

use serde_json::Value;
use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const LOOPBACK_PREFIX: &str = "http://127.0.0.1:";
const LAUNCHER_RELS: &[&str] = &["tools/standalone-launcher.mjs", "scripts/standalone-launcher.mjs"];

fn find_launcher(root: &Path) -> Option<PathBuf> {
    LAUNCHER_RELS.iter().map(|rel| root.join(rel)).find(|p| p.is_file())
}

fn resolve_root() -> PathBuf {
    for key in ["XIAOJINGYU_ROOT", "QQ_BRIDGE_ROOT"] {
        if let Ok(value) = env::var(key) {
            if !value.trim().is_empty() {
                return PathBuf::from(value);
            }
        }
    }
    if let Ok(exe) = env::current_exe() {
        let mut dir = exe.parent().map(Path::to_path_buf);
        while let Some(current) = dir {
            if find_launcher(&current).is_some() {
                return current;
            }
            dir = current.parent().map(Path::to_path_buf);
        }
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn parse_ready(line: &str) -> Option<(String, u16, bool)> {
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    if value.get("event").and_then(Value::as_str) != Some("ready") {
        return None;
    }
    let raw_url = value.get("url").and_then(Value::as_str)?;
    // 硬校验：只接受 http://127.0.0.1:<port> 回环来源。
    if !raw_url.starts_with(LOOPBACK_PREFIX) {
        return None;
    }
    let port = value.get("port").and_then(Value::as_u64)?;
    if port == 0 || port > u16::MAX as u64 {
        return None;
    }
    let port = port as u16;
    let parsed: tauri::Url = raw_url.parse().ok()?;
    if parsed.scheme() != "http"
        || parsed.host_str() != Some("127.0.0.1")
        || parsed.port() != Some(port)
        || parsed.path() != "/app"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let reused = value.get("reused").and_then(Value::as_bool).unwrap_or(false);
    Some((format!("{LOOPBACK_PREFIX}{port}/app"), port, reused))
}

fn terminate(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn clean_excerpt(raw: &str, max_chars: usize) -> String {
    let clean: String = raw.chars().filter(|c| !c.is_control() || *c == '\n').collect();
    let joined = clean
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    let chars: Vec<char> = joined.chars().collect();
    let start = chars.len().saturating_sub(max_chars);
    chars[start..].iter().collect()
}

fn stderr_summary(tail: &Arc<Mutex<String>>) -> String {
    tail.lock()
        .ok()
        .map(|text| clean_excerpt(&text, 300))
        .unwrap_or_default()
}

fn sanitize_code(raw: Option<&str>) -> String {
    let code: String = raw
        .unwrap_or("unknown")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect();
    if code.is_empty() { "unknown".to_string() } else { code }
}

pub struct BridgeHandle {
    child: Mutex<Child>,
    stdin: Mutex<Option<ChildStdin>>,
    _rx: Mutex<mpsc::Receiver<String>>,
    port: u16,
    reused: bool,
    url: String,
    launch_token: Mutex<Option<String>>,
}

impl BridgeHandle {
    pub fn launch() -> Result<Self, String> {
        let root = resolve_root();
        let node = env::var("XIAOJINGYU_NODE").unwrap_or_else(|_| "node".to_string());
        let launcher = find_launcher(&root)
            .ok_or_else(|| "未找到独立工作台启动器（tools/standalone-launcher.mjs）".to_string())?;
        let mut command = Command::new(node);
        command
            .arg(launcher)
            .arg("--json-handshake")
            .current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Ok(state_dir) = env::var("XIAOJINGYU_STATE_DIR") {
            if !state_dir.trim().is_empty() {
                command.arg("--state-dir").arg(state_dir);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW：拉起 node 子进程时不闪现控制台黑框。
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("无法启动独立工作台启动器：{error}"))?;
        let (Some(mut stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            terminate(&mut child);
            return Err("启动器缺少私有 stdio 管道".to_string());
        };

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let stderr_sink = Arc::clone(&stderr_tail);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buf = [0u8; 2048];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Ok(mut tail) = stderr_sink.lock() {
                            tail.push_str(&String::from_utf8_lossy(&buf[..n]));
                            if tail.len() > 8192 {
                                let mut start = tail.len() - 8192;
                                while !tail.is_char_boundary(start) {
                                    start += 1;
                                }
                                tail.drain(..start);
                            }
                        }
                    }
                }
            }
        });

        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if tx.send(line.trim_end().to_string()).is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let deadline = Instant::now() + Duration::from_secs(25);
        let mut ready = None;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            match rx.recv_timeout(remaining) {
                Ok(line) => {
                    let Ok(event) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };
                    match event.get("event").and_then(Value::as_str) {
                        Some("ready") => match parse_ready(&line) {
                            Some(parsed) => {
                                ready = Some(parsed);
                                break;
                            }
                            None => {
                                terminate(&mut child);
                                return Err(
                                    "拒绝启动器握手：URL 必须以 http://127.0.0.1: 开头且端口有效"
                                        .to_string(),
                                );
                            }
                        },
                        Some("error") => {
                            let code = sanitize_code(event.get("code").and_then(Value::as_str));
                            let message = clean_excerpt(
                                event.get("message").and_then(Value::as_str).unwrap_or(&code),
                                300,
                            );
                            let summary = stderr_summary(&stderr_tail);
                            terminate(&mut child);
                            let detail = if summary.is_empty() {
                                String::new()
                            } else {
                                format!("；日志摘要：{summary}")
                            };
                            return Err(format!("启动失败（{code}）：{message}{detail}"));
                        }
                        _ => continue,
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break
                }
            }
        }
        let Some((url, port, reused)) = ready else {
            terminate(&mut child);
            let summary = stderr_summary(&stderr_tail);
            let detail = if summary.is_empty() {
                String::new()
            } else {
                format!("；日志摘要：{summary}")
            };
            return Err(format!("启动器未完成握手（进程已退出或 25 秒超时）{detail}"));
        };

        // 经私有 stdin 管道申请启动令牌；ready 事件本身绝不含令牌。
        let mut launch_token = None;
        if writeln!(stdin, "{{\"cmd\":\"get-token\"}}").is_ok() && stdin.flush().is_ok() {
            let token_deadline = Instant::now() + Duration::from_secs(5);
            for _ in 0..16 {
                let remaining = token_deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let Ok(line) = rx.recv_timeout(remaining) else {
                    break;
                };
                let Ok(event) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                match event.get("event").and_then(Value::as_str) {
                    Some("token") => {
                        if let Some(token) = event.get("token").and_then(Value::as_str) {
                            if !token.is_empty() {
                                launch_token = Some(token.to_string());
                            }
                        }
                        break;
                    }
                    Some("token-denied") | Some("error") => break,
                    _ => continue,
                }
            }
        }

        Ok(Self {
            child: Mutex::new(child),
            stdin: Mutex::new(Some(stdin)),
            _rx: Mutex::new(rx),
            port,
            reused,
            url,
            launch_token: Mutex::new(launch_token),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn reused(&self) -> bool {
        self.reused
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    /// 读取当前有效启动令牌，供同一主窗口刷新后重复使用。
    pub fn take_token(&self) -> Option<String> {
        self.launch_token.lock().ok().and_then(|slot| slot.clone())
    }

    /// 通知启动器优雅退出（释放单实例锁/心跳/台账），超时后兜底强杀。
    pub fn shutdown(&self) {
        if let Ok(mut slot) = self.stdin.lock() {
            if let Some(mut stdin) = slot.take() {
                let _ = stdin.write_all(b"{\"cmd\":\"shutdown\"}\n");
                let _ = stdin.flush();
            }
        }
        let Ok(mut child) = self.child.lock() else {
            return;
        };
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        for _ in 0..30 {
            std::thread::sleep(Duration::from_millis(100));
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => {}
                Err(_) => break,
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for BridgeHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn handle_with_token(token: Option<&str>) -> BridgeHandle {
        #[cfg(windows)]
        let mut child = Command::new("cmd")
            .args(["/C", "exit 0"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn dummy cmd process");
        #[cfg(not(windows))]
        let mut child = Command::new("true")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn dummy true process");
        let _ = child.wait();
        let (_tx, rx) = mpsc::channel();
        BridgeHandle {
            child: Mutex::new(child),
            stdin: Mutex::new(None),
            _rx: Mutex::new(rx),
            port: 43210,
            reused: false,
            url: "http://127.0.0.1:43210/app".to_string(),
            launch_token: Mutex::new(token.map(str::to_string)),
        }
    }

    #[test]
    fn parse_ready_accepts_valid_loopback_app_events() {
        let fresh = r#"{"event":"ready","url":"http://127.0.0.1:43210/app","port":43210,"reused":false}"#;
        assert_eq!(
            parse_ready(fresh),
            Some(("http://127.0.0.1:43210/app".to_string(), 43210, false))
        );

        let reused = r#"{"event":"ready","url":"http://127.0.0.1:43210/app","port":43210,"reused":true}"#;
        assert_eq!(
            parse_ready(reused),
            Some(("http://127.0.0.1:43210/app".to_string(), 43210, true))
        );
    }

    #[test]
    fn parse_ready_rejects_invalid_events_and_urls() {
        let rejected = [
            r#"{"event":"starting","url":"http://127.0.0.1:43210/app","port":43210}"#,
            r#"{"event":"ready","url":"http://localhost:43210/app","port":43210}"#,
            r#"{"event":"ready","url":"http://192.168.1.1:43210/app","port":43210}"#,
            r#"{"event":"ready","url":"http://example.com:43210/app","port":43210}"#,
            r#"{"event":"ready","url":"https://127.0.0.1:43210/app","port":43210}"#,
            r#"{"event":"ready","url":"http://127.0.0.1:43211/app","port":43210}"#,
            r#"{"event":"ready","url":"http://127.0.0.1:0/app","port":0}"#,
            r#"{"event":"ready","url":"http://127.0.0.1:43210/","port":43210}"#,
            r#"{"event":"ready","url":"http://127.0.0.1:43210/admin","port":43210}"#,
            r#"{"event":"ready","url":"http://user@127.0.0.1:43210/app","port":43210}"#,
        ];
        for line in rejected {
            assert_eq!(parse_ready(line), None, "expected {line} to be rejected");
        }
        let with_creds = format!(
            r#"{{"event":"ready","url":"{}{}127.0.0.1:43210/app","port":43210}}"#,
            "http://", "u:p@"
        );
        assert_eq!(
            parse_ready(&with_creds),
            None,
            "expected credentialed url to be rejected"
        );
    }

    #[test]
    fn sanitize_code_strips_controls_caps_length_and_falls_back_to_unknown() {
        assert_eq!(sanitize_code(None), "unknown");
        assert_eq!(sanitize_code(Some("")), "unknown");
        assert_eq!(sanitize_code(Some("!!!\n\t\x00")), "unknown");
        assert_eq!(sanitize_code(Some("E_AUTH-01\x07\n!bad")), "E_AUTH-01bad");

        let long = "a".repeat(100);
        let sanitized = sanitize_code(Some(&long));
        assert_eq!(sanitized.len(), 64);
        assert!(sanitized.chars().all(|c| c == 'a'));
    }

    #[test]
    fn clean_excerpt_strips_controls_joins_lines_and_caps_tail() {
        let raw = "  first\x07 line \n\n\x00 second\tline  \n";
        assert_eq!(clean_excerpt(raw, 100), "first line | secondline");

        let long = "0123456789abcdefghij";
        assert_eq!(clean_excerpt(long, 6), "efghij");

        assert_eq!(clean_excerpt("\x00\x07  \n\t\n", 50), "");
    }

    #[test]
    fn take_token_is_repeatable_and_preserves_none() {
        let with_token = handle_with_token(Some("tok-reload-123"));
        assert_eq!(with_token.take_token().as_deref(), Some("tok-reload-123"));
        assert_eq!(with_token.take_token().as_deref(), Some("tok-reload-123"));
        assert_eq!(with_token.take_token().as_deref(), Some("tok-reload-123"));

        let without_token = handle_with_token(None);
        assert_eq!(without_token.take_token(), None);
        assert_eq!(without_token.take_token(), None);
    }
}
