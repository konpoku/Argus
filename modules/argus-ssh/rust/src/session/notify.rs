// Only the bundled installer is executable. A Bark key travels on stdin,
// never in the remote shell command, hook definitions, logs or SSH events.
use super::{ChannelMsg, Result, Verify, WRITE, client, pending, timeout, wait_success};
use serde::{Deserialize, Serialize};
use std::{future::Future, pin::Pin, sync::Arc};
use zeroize::ZeroizeOnDrop;

#[derive(Serialize, Deserialize, ZeroizeOnDrop)]
pub struct Request {
    action: String,
    home: String,
    #[serde(default)]
    service: String,
    #[serde(default)]
    key: String,
}

pub type Operation = Pin<Box<dyn Future<Output = (u32, String)> + Send>>;

pub async fn next(current: &mut Option<Operation>) -> (u32, String) {
    match current {
        Some(op) => op.as_mut().await,
        None => pending().await,
    }
}

fn command() -> String {
    let hook = include_str!("notify_hook.py");
    let functions = hook.split("\nif __name__").next().unwrap();
    let source = format!(
        "{}\nHOOK_SOURCE = {}\n{}",
        functions,
        serde_json::to_string(hook).unwrap(),
        include_str!("notify_setup.py")
    );
    format!("exec python3 -I -c '{}'", source.replace('\'', "'\\''"))
}

pub async fn start(id: u32, ssh: Arc<client::Handle<Verify>>, request: Request) -> (u32, String) {
    let result = timeout(WRITE, run(&ssh, request))
        .await
        .unwrap_or(Err("timeout"));
    (id, result.unwrap_or_else(str::to_owned))
}

async fn run(ssh: &client::Handle<Verify>, request: Request) -> Result<String> {
    if !request.home.starts_with('/')
        || request.home.len() > 4096
        || request.key.len() > 64
        || request.service.len() > 8
        || request.action.len() > 10
    {
        return Err("invalid");
    }
    let mut ch = ssh.channel_open_session().await.map_err(|_| "channel")?;
    ch.exec(true, command()).await.map_err(|_| "channel")?;
    wait_success(&mut ch).await?;
    let data = serde_json::to_vec(&request).map_err(|_| "invalid")?;
    ch.data_bytes(data).await.map_err(|_| "channel")?;
    ch.eof().await.map_err(|_| "channel")?;
    let mut buf = Vec::new();
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Data { data } if buf.len() + data.len() <= 256 => {
                buf.extend_from_slice(&data)
            }
            ChannelMsg::Data { .. } => return Err("io"),
            ChannelMsg::ExitStatus { exit_status } if exit_status != 0 => return Err("python"),
            ChannelMsg::Eof | ChannelMsg::Close => break,
            _ => {}
        }
    }
    let _ = ch.close().await;
    let text = std::str::from_utf8(&buf).map_err(|_| "io")?.trim();
    let status = text.strip_prefix("ARGUS_NOTIFY ").ok_or("python")?;
    if request.action == "topic"
        && status.strip_prefix("topic:argus-").is_some_and(|suffix| {
            suffix.len() == 32 && suffix.bytes().all(|b| b.is_ascii_hexdigit())
        })
    {
        return Ok(status.to_owned());
    }
    [
        "off",
        "ntfy",
        "bark",
        "sent",
        "delivery",
        "installed",
        "home",
        "conflict",
        "occupied",
        "partial",
        "invalid",
        "io",
    ]
    .into_iter()
    .find(|&s| s == status)
    .map(str::to_owned)
    .ok_or("io")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_installer_uses_stdin_and_never_runs_the_hook_on_import() {
        let dir = std::env::temp_dir().join(format!("argus-notify-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", &command()])
            .env("CODEX_HOME", &dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        serde_json::to_writer(
            child.stdin.take().unwrap(),
            &serde_json::json!({"action":"status","home":dir}),
        )
        .unwrap();
        let output = child.wait_with_output().unwrap();
        std::fs::remove_dir(&dir).unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"ARGUS_NOTIFY off\n");
    }
}
