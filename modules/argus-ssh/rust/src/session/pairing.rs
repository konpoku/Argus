// A pairing handle has no PTY, Codex proxy or generic remote command path.
// A second SSH handshake proves possession of the new device key.
use super::{
    CONNECT, Command, Config, Credential, Event, Result, emit, login, mpsc, timeout, wait_success,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use russh::keys::{
    PrivateKey,
    ssh_key::{LineEnding, private::Ed25519Keypair},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::{ZeroizeOnDrop, Zeroizing};

#[derive(Deserialize, ZeroizeOnDrop)]
pub struct Ticket {
    id: String,
    seed: String,
    expires: u64,
}

fn serialize_key(key: &PrivateKey) -> Result<String> {
    Ok(key
        .to_openssh(LineEnding::LF)
        .map_err(|_| "privateKey")?
        .to_string())
}

fn code(id: &str, public: &str) -> String {
    let digest = Sha256::digest(format!("argus-pair-v1:{id}:{public}"));
    format!(
        "{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5]
    )
}

async fn channel(
    config: &mut Config,
    key: &PrivateKey,
    out: &mpsc::Sender<Event>,
) -> Result<(russh::client::Handle<super::Verify>, super::Shell)> {
    config.credential = Some(Credential {
        kind: "key".into(),
        value: serialize_key(key)?,
        passphrase: None,
    });
    let ssh = login(config, out).await?.ok_or("hostKeyChanged")?;
    let mut ch = ssh.channel_open_session().await.map_err(|_| "channel")?;
    ch.exec(true, "argus-pair-v1")
        .await
        .map_err(|_| "channel")?;
    wait_success(&mut ch).await?;
    Ok((ssh, ch))
}

async fn expect(stream: &mut russh::ChannelStream<russh::client::Msg>, msg: &[u8]) -> Result<()> {
    let mut buf = vec![0; msg.len()];
    stream
        .read_exact(&mut buf)
        .await
        .map_err(|_| "pairClosed")?;
    if buf != msg {
        return Err("pairClosed");
    }
    Ok(())
}

async fn exchange(
    config: &mut Config,
    ticket: Ticket,
    input: &mut mpsc::Receiver<Command>,
    out: &mpsc::Sender<Event>,
) -> Result<()> {
    let mut seed = Zeroizing::new([0u8; 32]);
    if STANDARD
        .decode_slice(&ticket.seed, seed.as_mut())
        .map_err(|_| "pairInvalid")?
        != 32
    {
        return Err("pairInvalid");
    }
    let bootstrap = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
    let (_first, ch) = timeout(CONNECT, channel(config, &bootstrap, out))
        .await
        .map_err(|_| "timeout")??;
    drop(bootstrap);
    getrandom::fill(seed.as_mut()).map_err(|_| "privateKey")?;
    let device = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
    drop(seed);
    let blob = STANDARD.encode(device.public_key().to_bytes().map_err(|_| "privateKey")?);
    let display = code(&ticket.id, &blob);
    drop(ticket);
    let mut first = ch.into_stream();
    first
        .write_all(format!("{blob}\n").as_bytes())
        .await
        .map_err(|_| "pairClosed")?;
    emit(out, Event::PairCode { code: display }).await?;
    expect(&mut first, b"VERIFY\n").await?;
    let (_second, ch) = timeout(CONNECT, channel(config, &device, out))
        .await
        .map_err(|_| "timeout")??;
    let mut second = ch.into_stream();
    second
        .write_all(b"PROVE\n")
        .await
        .map_err(|_| "pairClosed")?;
    expect(&mut second, b"SAVE\n").await?;
    let value = serialize_key(&device)?;
    drop(device);
    emit(out, Event::PairKey { value }).await?;
    if !matches!(input.recv().await, Some(Command::PairSaved)) {
        return Err("pairClosed");
    }
    second
        .write_all(b"SAVED\n")
        .await
        .map_err(|_| "pairClosed")?;
    expect(&mut second, b"DONE\n").await?;
    emit(out, Event::Paired).await
}

pub async fn run(
    config: &mut Config,
    ticket: Ticket,
    input: &mut mpsc::Receiver<Command>,
    out: &mpsc::Sender<Event>,
) -> Result<()> {
    if config
        .fingerprint
        .as_ref()
        .is_none_or(|s| !s.starts_with("SHA256:") || s.len() != 50)
        || config.credential.is_some()
        || ticket.id.len() != 32
        || !ticket.id.bytes().all(|b| b.is_ascii_hexdigit())
        || ticket.seed.len() != 44
    {
        return Err("pairInvalid");
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "pairExpired")?
        .as_secs();
    let ttl = ticket.expires.saturating_sub(now);
    if !(1..=130).contains(&ttl) {
        return Err("pairExpired");
    }
    timeout(
        Duration::from_secs(ttl),
        exchange(config, ticket, input, out),
    )
    .await
    .map_err(|_| "pairExpired")?
}
