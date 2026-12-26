//! One authenticated SSH connection, separate exec (Codex) and PTY (shell) channels.
//! Only an explicitly opened web preview binds a temporary loopback port.
mod download;
mod notify;
mod pairing;
mod preview;
use std::future::{Future, pending};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use russh::{Channel, ChannelMsg, ChannelStream, client, keys};
use serde::{Deserialize, Serialize};
use tokio::{
    sync::mpsc,
    time::{interval, timeout},
};
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use zeroize::ZeroizeOnDrop;

type Result<T> = std::result::Result<T, &'static str>;
type Socket = WebSocketStream<ChannelStream<client::Msg>>;
type Shell = Channel<client::Msg>;
const CONNECT: Duration = Duration::from_secs(20);
const WRITE: Duration = Duration::from_secs(12);
const MAX_PACKET: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
pub struct Config {
    host: String,
    port: u16,
    user: String,
    fingerprint: Option<String>,
    credential: Option<Credential>,
    pairing: Option<pairing::Ticket>,
    binary: Option<String>,
    socket: Option<String>,
}

#[derive(Deserialize, ZeroizeOnDrop)]
struct Credential {
    kind: String,
    value: String,
    passphrase: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Command {
    Frame {
        text: String,
    },
    ProxyOpen,
    PairSaved,
    Notify {
        id: u32,
        request: notify::Request,
    },
    DownloadOpen {
        id: u32,
        path: String,
        local: String,
        size: Option<u64>,
        limit: u64,
    },
    DownloadCancel {
        id: u32,
    },
    PreviewOpen {
        id: u32,
        port: u16,
    },
    PreviewClose {
        id: u32,
    },
    PtyOpen {
        id: u32,
        cols: u32,
        rows: u32,
    },
    PtyWrite {
        id: u32,
        data: String,
    },
    PtyResize {
        id: u32,
        cols: u32,
        rows: u32,
    },
    PtyClose {
        id: u32,
    },
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Event {
    HostKey {
        fingerprint: String,
        algorithm: String,
    },
    Failure {
        code: &'static str,
    },
    PairCode {
        code: String,
    },
    PairKey {
        value: String,
    },
    Paired,
    Connected,
    Ready,
    Unavailable {
        code: &'static str,
    },
    Frame {
        text: String,
    },
    NotifyResult {
        id: u32,
        code: String,
    },
    DownloadProgress {
        id: u32,
        bytes: u64,
    },
    DownloadClosed {
        id: u32,
        code: &'static str,
        bytes: u64,
    },
    PreviewReady {
        id: u32,
        port: u16,
    },
    PreviewClosed {
        id: u32,
        code: &'static str,
    },
    PtyReady {
        id: u32,
    },
    PtyData {
        id: u32,
        data: String,
    },
    PtyClosed {
        id: u32,
        code: &'static str,
    },
}

struct Verify {
    expected: Option<String>,
    seen: Arc<Mutex<Option<(String, String)>>>,
}

impl client::Handler for Verify {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        offered: &keys::PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let key = offered.public_key();
        let actual = key.fingerprint(keys::HashAlg::Sha256).to_string();
        let accepted = self.expected.as_ref() == Some(&actual);
        *self.seen.lock().unwrap() = Some((actual, key.algorithm().to_string()));
        // Discovery deliberately stops here, before any user authentication.
        Ok(accepted)
    }
}

async fn login(
    config: &mut Config,
    out: &mpsc::Sender<Event>,
) -> Result<Option<client::Handle<Verify>>> {
    let seen = Arc::new(Mutex::new(None));
    let handler = Verify {
        expected: config.fingerprint.clone(),
        seen: seen.clone(),
    };
    let options = Arc::new(client::Config {
        nodelay: true,
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    });
    let ssh = client::connect(options, (config.host.as_str(), config.port), handler).await;
    let offered = seen.lock().unwrap().clone();
    if let Some((fingerprint, algorithm)) = offered {
        if config.fingerprint.is_none() {
            out.send(Event::HostKey {
                fingerprint,
                algorithm,
            })
            .await
            .map_err(|_| "closed")?;
            return Ok(None);
        }
        if config.fingerprint.as_ref() != Some(&fingerprint) {
            return Err("hostKeyChanged");
        }
    }
    let mut ssh = ssh.map_err(|_| "connect")?;
    let secret = config.credential.take().ok_or("credential")?;
    let user = config.user.clone();
    let ok = match secret.kind.as_str() {
        "key" => {
            let private_key = tokio::task::spawn_blocking(move || {
                keys::decode_secret_key(
                    &secret.value,
                    secret.passphrase.as_deref().filter(|v| !v.is_empty()),
                )
            })
            .await
            .map_err(|_| "privateKey")?
            .map_err(|_| "privateKey")?;
            let hash = if private_key.algorithm().is_rsa() {
                ssh.best_supported_rsa_hash()
                    .await
                    .map_err(|_| "privateKey")?
                    .flatten()
            } else {
                None
            };
            let key = keys::PrivateKeyWithHashAlg::new(Arc::new(private_key), hash);
            ssh.authenticate_publickey(user, key)
                .await
                .map_err(|_| "authentication")?
                .success()
        }
        "password" => {
            let auth = ssh
                .authenticate_password(user.clone(), &secret.value)
                .await
                .map_err(|_| "authentication")?;
            if auth.success() {
                true
            } else {
                // A number of sshd configurations expose password login only via PAM.
                use client::KeyboardInteractiveAuthResponse as Reply;
                match ssh
                    .authenticate_keyboard_interactive_start(user, None)
                    .await
                {
                    Ok(Reply::InfoRequest { prompts, .. })
                        if prompts.len() == 1
                            && !prompts[0].echo
                            && prompts[0].prompt.to_lowercase().contains("password") =>
                    {
                        matches!(
                            ssh.authenticate_keyboard_interactive_respond(vec![
                                secret.value.clone()
                            ])
                            .await,
                            Ok(Reply::Success)
                        )
                    }
                    _ => false,
                }
            }
        }
        _ => false,
    };
    if !ok {
        return Err("authentication");
    }
    Ok(Some(ssh))
}

fn shell_path(value: &str) -> Result<String> {
    if !value.starts_with('/') || value.chars().any(char::is_control) || value.len() > 4096 {
        return Err("path");
    }
    Ok(format!("'{}'", value.replace('\'', "'\\''")))
}

fn proxy_command(config: &Config) -> Result<String> {
    let binary = match config.binary.as_deref().filter(|v| !v.is_empty()) {
        Some(value) => shell_path(value)?,
        None => "''".to_owned(),
    };
    let socket = match config.socket.as_deref().filter(|v| !v.is_empty()) {
        Some(value) => format!(" --sock {}", shell_path(value)?),
        None => String::new(),
    };
    let script = include_str!("session/proxy.sh")
        .trim()
        .replace('\'', "'\\''");
    Ok(format!(
        "exec /bin/sh -c '{script}' argus-proxy {binary}{socket}"
    ))
}

// Read a bounded, fixed status line before handing the channel to Tungstenite.
// The proxy waits for the HTTP Upgrade, so it cannot send WebSocket data yet.
async fn proxy_ready(channel: &mut Shell) -> Result<()> {
    let mut line = Vec::new();
    let mut received = 0;
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => {
                received += data.len();
                if received > 4096 {
                    return Err("proxy");
                }
                for &byte in data.iter() {
                    if byte == b'\n' {
                        match line.as_slice() {
                            b"ARGUS_CODEX_READY" => return Ok(()),
                            b"ARGUS_CODEX_MISSING" => return Err("codexMissing"),
                            b"ARGUS_CODEX_PATH" => return Err("codexPath"),
                            _ => line.clear(),
                        }
                    } else {
                        line.push(byte);
                    }
                }
            }
            Some(
                ChannelMsg::Failure
                | ChannelMsg::ExitStatus { .. }
                | ChannelMsg::Close
                | ChannelMsg::Eof,
            )
            | None => return Err("proxy"),
            _ => {}
        }
    }
}

async fn proxy(ssh: &client::Handle<Verify>, config: &Config) -> Result<Socket> {
    let mut channel = ssh.channel_open_session().await.map_err(|_| "channel")?;
    channel
        .exec(true, proxy_command(config)?)
        .await
        .map_err(|_| "proxy")?;
    wait_success(&mut channel).await?;
    proxy_ready(&mut channel).await?;
    let options = WebSocketConfig::default()
        .max_message_size(Some(MAX_PACKET))
        .max_frame_size(Some(MAX_PACKET));
    // The URI only supplies HTTP Upgrade headers to the SSH byte stream.
    let (socket, _) =
        client_async_with_config("ws://localhost/", channel.into_stream(), Some(options))
            .await
            .map_err(|_| "proxy")?;
    Ok(socket)
}

async fn wait_success(channel: &mut Shell) -> Result<()> {
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Success) => return Ok(()),
            Some(
                ChannelMsg::Failure
                | ChannelMsg::ExitStatus { .. }
                | ChannelMsg::Close
                | ChannelMsg::Eof,
            )
            | None => return Err("channel"),
            _ => {}
        }
    }
}

fn size(cols: u32, rows: u32) -> (u32, u32) {
    (cols.clamp(2, 500), rows.clamp(1, 300))
}

async fn open_shell(ssh: &client::Handle<Verify>, cols: u32, rows: u32) -> Result<Shell> {
    let (cols, rows) = size(cols, rows);
    let mut channel = ssh.channel_open_session().await.map_err(|_| "channel")?;
    channel
        .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
        .await
        .map_err(|_| "pty")?;
    wait_success(&mut channel).await?;
    channel.request_shell(true).await.map_err(|_| "shell")?;
    wait_success(&mut channel).await?;
    Ok(channel)
}

async fn emit(out: &mpsc::Sender<Event>, event: Event) -> Result<()> {
    out.send(event).await.map_err(|_| "closed")
}

async fn next_pty(pty: &mut Option<(u32, Shell)>) -> (u32, Option<ChannelMsg>) {
    match pty {
        Some((id, channel)) => (*id, channel.wait().await),
        None => pending().await,
    }
}

async fn next_frame(socket: &mut Option<Socket>) -> Result<Message> {
    match socket {
        Some(ws) => match ws.next().await {
            Some(Ok(message)) => Ok(message),
            Some(Err(tokio_tungstenite::tungstenite::Error::Capacity(_))) => Err("oversized"),
            _ => Err("disconnected"),
        },
        None => pending().await,
    }
}

// Opening a new proxy must not stop traffic on an existing PTY. The future
// borrows the authenticated connection. Dropping it closes just its channel.
type Opening<'a> = Pin<Box<dyn Future<Output = Result<Socket>> + Send + 'a>>;

fn open_proxy<'a>(ssh: &'a client::Handle<Verify>, config: &'a Config) -> Opening<'a> {
    Box::pin(async move {
        timeout(CONNECT, proxy(ssh, config))
            .await
            .map_err(|_| "timeout")?
    })
}

async fn next_proxy(opening: &mut Option<Opening<'_>>) -> Result<Socket> {
    match opening {
        Some(future) => future.await,
        None => pending().await,
    }
}

async fn deliver_frame(
    socket: &mut Option<Socket>,
    frame: Result<Message>,
    out: &mpsc::Sender<Event>,
) -> Result<()> {
    match frame? {
        Message::Text(text) => {
            emit(
                out,
                Event::Frame {
                    text: text.to_string(),
                },
            )
            .await
        }
        Message::Ping(_) => {
            if let Some(ws) = socket.as_mut() {
                timeout(WRITE, ws.flush())
                    .await
                    .map_err(|_| "timeout")?
                    .map_err(|_| "disconnected")?;
            }
            Ok(())
        }
        Message::Close(_) => Err("disconnected"),
        Message::Binary(_) => Err("protocol"),
        _ => Ok(()),
    }
}

pub async fn run(
    mut config: Config,
    mut input: mpsc::Receiver<Command>,
    out: &mpsc::Sender<Event>,
) -> Result<()> {
    if let Some(ticket) = config.pairing.take() {
        return pairing::run(&mut config, ticket, &mut input, out).await;
    }
    let Some(ssh) = timeout(CONNECT, login(&mut config, out))
        .await
        .map_err(|_| "timeout")??
    else {
        return Ok(());
    };
    emit(out, Event::Connected).await?;
    let ssh = Arc::new(ssh);
    let mut preview: Option<preview::Preview> = None;
    let mut notification: Option<notify::Operation> = None;
    let mut transfer: Option<download::Transfer> = None;
    let mut socket: Option<Socket> = None;
    let mut opening = Some(open_proxy(&ssh, &config));
    let mut pty: Option<(u32, Shell)> = None;
    let mut tick = interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            _ = tick.tick() => if ssh.is_closed() { return Err("disconnected"); },
            (id,code) = notify::next(&mut notification) => {
                notification = None;
                emit(out, Event::NotifyResult { id, code }).await?;
            }
            (id,result) = download::next(&mut transfer) => {
                transfer=None;
                let (code,bytes)=match result {Ok(bytes)=>("ok",bytes),Err(code)=>(code,0)};
                emit(out,Event::DownloadClosed{id,code,bytes}).await?;
            }
            result = preview::accept(&preview) => {
                if let Some(view)=preview.as_mut() {
                    if let Ok(stream)= result {view.serve(ssh.clone(),stream)}
                    else{
                        let id=view.id;
                        preview=None;
                        emit(out, Event::PreviewClosed{id,code:"preview"}).await?;
                    }
                }
            },
            ready = next_proxy(&mut opening) => {
                opening = None;
                match ready {
                    Ok(ws) => {
                        socket = Some(ws);
                        emit(out, Event::Ready).await?;
                    }
                    Err(code) => emit(out, Event::Unavailable { code }).await?,
                }
            },
            frame = next_frame(&mut socket) => {
                if let Err(code) = deliver_frame(&mut socket, frame, out).await {
                    if pty.is_none() || ssh.is_closed() { return Err(code); }
                    socket = None;
                    emit(out, Event::Unavailable { code }).await?;
                }
            },
            (id, msg) = next_pty(&mut pty) => match msg {
                Some(ChannelMsg::Data {data} | ChannelMsg::ExtendedData {data, ..}) =>
                    emit(out, Event::PtyData { id, data: STANDARD.encode(data) }).await?,
                None | Some(ChannelMsg::Eof | ChannelMsg::Close) => {
                    pty = None;
                    emit(out, Event::PtyClosed { id, code: "exit" }).await?;
                }
                _ => {}
            },
            instruction = input.recv() => match instruction {
                None => break,
                Some(Command::ProxyOpen) => {
                    if opening.is_none() {
                        socket = None;
                        opening = Some(open_proxy(&ssh, &config));
                    }
                }
                Some(Command::Frame {text}) => {
                    // A queued frame may arrive just after an unavailability
                    // notification. Its RPC has already failed. Never replay it.
                    let Some(ws) = socket.as_mut() else {continue};
                    let result = timeout(WRITE, ws.send(Message::Text(text.into()))).await;
                    if !matches!(result, Ok(Ok(()))) {
                        if pty.is_none() || ssh.is_closed() { return Err("disconnected"); }
                        socket = None;
                        emit(out, Event::Unavailable {code:"disconnected"}).await?;
                    }
                }
                Some(Command::Notify {id,request}) => {
                    if notification.is_some() {
                        emit(out, Event::NotifyResult {id,code:"busy".into()}).await?;
                    } else {
                        notification=Some(Box::pin(notify::start(id,ssh.clone(),request)));
                    }
                }
                Some(Command::DownloadOpen{id,path,local,size,limit}) => {
                    if transfer.is_some() {
                        emit(out,Event::DownloadClosed{id,code:"downloading",bytes:0}).await?;
                    } else {
                        transfer=Some(download::Transfer::new(id,ssh.clone(),out.clone(),download::Request{path,local,size,limit}));
                    }
                }
                Some(Command::DownloadCancel{id}) => {
                    if transfer.as_ref().is_some_and(|active| active.id==id) {
                        transfer=None;
                        emit(out,Event::DownloadClosed{id,code:"cancelled",bytes:0}).await?;
                    }
                }
                Some(Command::PreviewOpen{id,port})=>{
                    if preview.is_some()||port==0{
                        emit(out,Event::PreviewClosed{id,code:"preview"}).await?;
                        continue;
                    }
                    match preview::Preview::open(id,port).await {
                        Ok(view)=>{
                            let port=view.local;
                            preview=Some(view);
                            emit(out,Event::PreviewReady{id,port}).await?;
                        }
                        Err(_)=>emit(out,Event::PreviewClosed{id,code:"preview"}).await?
                    }
                }
                Some(Command::PreviewClose{id})=>{
                    if preview.as_ref().is_some_and(|view|view.id==id){
                        preview=None;
                        emit(out,Event::PreviewClosed{id,code:"exit"}).await?;
                    }
                }
                Some(Command::PtyOpen {id, cols, rows}) => {
                    if pty.is_some() {
                        emit(out, Event::PtyClosed { id, code: "busy" }).await?;
                        continue;
                    }
                    match timeout(WRITE, open_shell(&ssh, cols, rows)).await {
                        Ok(Ok(ch)) => {
                            pty = Some((id, ch));
                            emit(out, Event::PtyReady {id}).await?;
                        }
                        _ => emit(out, Event::PtyClosed {id, code: "pty"}).await?
                    }
                }
                Some(Command::PtyClose {id}) => {
                    if pty.as_ref().is_some_and(|(active, _)| id == *active) {
                        if let Some((_, ch)) = pty.take() { let _ = timeout(WRITE, ch.close()).await; }
                        emit(out, Event::PtyClosed { id, code: "exit" }).await?;
                    }
                }
                Some(cmd) => {
                    let Some((active, ch)) = pty.as_ref() else {continue};
                    let result = match cmd {
                        Command::PtyWrite {id, data} if id == *active =>
                            timeout(WRITE, ch.data_bytes(data.into_bytes())).await,
                        Command::PtyResize {id, cols, rows} if id == *active => {
                            let (cols, rows) = size(cols, rows);
                            timeout(WRITE, ch.window_change(cols, rows, 0, 0)).await
                        }
                        _ => continue,
                    };
                    if !matches!(result, Ok(Ok(()))) {
                        emit(out, Event::PtyClosed { id: *active, code: "pty" }).await?;
                        pty = None;
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    mod discovery {
        use super::*;
        use std::{
            fs,
            os::unix::fs::{PermissionsExt, symlink},
            path::PathBuf,
            process::Command,
            sync::atomic::{AtomicUsize, Ordering},
        };

        struct Home(PathBuf);

        impl Drop for Home {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        impl Home {
            fn new() -> Self {
                static NEXT: AtomicUsize = AtomicUsize::new(0);
                let home = loop {
                    let n = NEXT.fetch_add(1, Ordering::Relaxed);
                    let dir =
                        std::env::temp_dir().join(format!("argus ssh {} {n}", std::process::id()));
                    match fs::create_dir(&dir) {
                        Ok(()) => break Self(dir),
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                        Err(e) => panic!("create test home: {e}"),
                    }
                };
                fs::create_dir(home.0.join("system")).unwrap();
                for tool in ["sort", "head"] {
                    symlink(format!("/usr/bin/{tool}"), home.0.join("system").join(tool)).unwrap();
                }
                // A stale /usr/bin/node is the failure mode on npm + nvm hosts.
                home.install("system/node", "#!/bin/sh\nexit 42\n");
                home
            }
            fn install(&self, path: &str, text: &str) -> PathBuf {
                let file = self.0.join(path);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(&file, text).unwrap();
                fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
                file
            }
            fn npm(&self, dir: &str, label: &str) -> PathBuf {
                self.install(
                    &format!("{dir}/node"),
                    &format!("#!/bin/sh\nshift\nprintf '%s\\n' '{label}' \"$@\"\n"),
                );
                self.install(&format!("{dir}/codex"), "#!/usr/bin/env node\n")
            }
            fn run(&self, binary: Option<PathBuf>, status: i32) -> String {
                let mut config: Config = serde_json::from_str(
                    r#"{"host":"a","port":22,"user":"dev","socket":"/path with space/it's.sock"}"#,
                )
                .unwrap();
                config.binary = binary.map(|p| p.to_str().unwrap().to_string());
                // Never discover a developer's real CLI, even if it is in /usr/local.
                let cmd = proxy_command(&config)
                    .unwrap()
                    .replace(":/opt/homebrew/bin:/usr/local/bin", "");
                let result = Command::new("/bin/sh")
                    .env_clear()
                    .env("HOME", &self.0)
                    .env("PATH", self.0.join("system"))
                    .current_dir(&self.0)
                    .args(["-c", &cmd])
                    .output()
                    .unwrap();
                assert_eq!(
                    result.status.code(),
                    Some(status),
                    "{}",
                    String::from_utf8_lossy(&result.stderr)
                );
                String::from_utf8(result.stdout).unwrap()
            }
        }

        #[test]
        fn managed_packages_work_in_non_interactive_sessions() {
            let home = Home::new();
            for package in ["standalone", "app-server-daemon"] {
                let cli = home.install(
                    &format!(".codex/packages/{package}/current/bin/codex"),
                    "#!/bin/sh\nprintf '%s\\n' \"$@\"\n",
                );
                assert_eq!(
                    home.run(None, 0),
                    "ARGUS_CODEX_READY\napp-server\nproxy\n--sock\n/path with space/it's.sock\n"
                );
                fs::remove_file(cli).unwrap();
            }
        }

        #[test]
        fn nvm_default_and_latest_available_use_the_sibling_node() {
            let home = Home::new();
            for version in ["9.0.1", "22.9.4", "22.12.0", "26.14.0"] {
                home.npm(&format!(".nvm/versions/node/v{version}/bin"), version);
            }
            home.install(".nvm/versions/node/v30.0.0/bin/node", "#!/bin/sh\nexit 1\n");
            for (preferred, actual) in [
                ("22", "22.12.0"),
                ("v22.9", "22.9.4"),
                ("lts/*", "26.14.0"),
                ("$(touch unexpected)", "26.14.0"),
            ] {
                home.install(".nvm/alias/default", preferred);
                assert_eq!(
                    home.run(None, 0),
                    format!(
                        "ARGUS_CODEX_READY\n{actual}\napp-server\nproxy\n--sock\n/path with space/it's.sock\n"
                    )
                );
            }
            assert!(!home.0.join("unexpected").exists());
        }

        #[test]
        fn npm_prefix_and_explicit_cli_are_quoted_and_no_shell_profile_is_sourced() {
            let home = Home::new();
            home.install(".profile", "exit 17\n");
            assert_eq!(home.run(None, 127), "ARGUS_CODEX_MISSING\n");
            home.npm(".npm-global/bin", "npm");
            assert!(home.run(None, 0).starts_with("ARGUS_CODEX_READY\nnpm\n"));
            let cli = home.npm("developer's folder $(exit 99)/bin", "explicit");
            assert!(
                home.run(Some(cli), 0)
                    .starts_with("ARGUS_CODEX_READY\nexplicit\n")
            );
            assert_eq!(
                home.run(Some(home.0.join("gone")), 126),
                "ARGUS_CODEX_PATH\n"
            );
        }
    }

    #[test]
    fn fixed_command_only() {
        let mut c: Config =
            serde_json::from_str(r#"{"host":"a","port":22,"user":"user"}"#).unwrap();
        assert!(proxy_command(&c).unwrap().ends_with("argus-proxy ''"));
        c.binary = Some("/tool/a'b $(hello)".into());
        c.socket = Some("/home/me/my socket".into());
        assert!(
            proxy_command(&c)
                .unwrap()
                .ends_with(r#"argus-proxy '/tool/a'\''b $(hello)' --sock '/home/me/my socket'"#)
        );
        for bad in ["relative", "x; env", "/path\nmore", "/a\0b"] {
            assert!(shell_path(bad).is_err());
        }
    }
}
