//! Teleport SSH: a `tsh` matching the cluster's version (downloaded from cdn.teleport.dev into the app's
//! data folder) logs in and carries the connection (`tsh proxy ssh`); Kermius speaks SSH over it with the
//! certificate tsh keeps in ~/.tsh, so a login is shared with any other tsh on the machine.
use crate::model::Host;
use crate::ssh::Logger;
use futures_util::StreamExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// Error prefix: the UI offers a login when it sees it.
pub const LOGIN_REQUIRED: &str = "TELEPORT_LOGIN";

/// `host:port` of the proxy (port 443 unless given).
pub fn proxy_addr(proxy: &str) -> String {
    let p = proxy.trim().trim_start_matches("https://").trim_end_matches('/');
    if p.rsplit_once(':').is_some_and(|(_, port)| port.parse::<u16>().is_ok()) {
        p.to_string()
    } else {
        format!("{p}:443")
    }
}

fn proxy_host(proxy: &str) -> String {
    let a = proxy_addr(proxy);
    a.rsplit_once(':').map(|(h, _)| h.to_string()).unwrap_or(a)
}

/// The Teleport user: the host's own, else its SSH login.
pub fn user(host: &Host) -> String {
    if host.teleport_user.trim().is_empty() { host.username.trim().to_string() } else { host.teleport_user.trim().to_string() }
}

fn root() -> Result<PathBuf, String> {
    dirs::data_dir().map(|d| d.join(crate::IDENTIFIER).join("tsh")).ok_or_else(|| "No data folder".into())
}

/// The client version the cluster wants (its tools version, else its own).
async fn cluster_version(proxy: &str) -> Result<String, String> {
    let url = format!("https://{}/webapi/ping", proxy_addr(proxy));
    let body = reqwest::Client::new()
        .get(&url)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Teleport proxy {}: {e}", proxy_addr(proxy)))?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_slice(&body).map_err(|_| format!("{url} is not a Teleport proxy"))?;
    let tools = v["auto_update"]["tools_version"].as_str().unwrap_or("");
    let ver = if tools.is_empty() { v["server_version"].as_str().unwrap_or("") } else { tools };
    if ver.is_empty() || !ver.chars().all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c)) {
        return Err(format!("{url}: no server version"));
    }
    Ok(ver.to_string())
}

/// Where tsh sits inside a version folder, and the archive member it comes from.
fn layout() -> (&'static str, &'static str) {
    if cfg!(windows) {
        ("tsh.exe", "tsh.exe")
    } else if cfg!(target_os = "macos") {
        ("tsh.app/Contents/MacOS/tsh", "teleport/tsh.app")
    } else {
        ("tsh", "teleport/tsh")
    }
}

fn archive(ver: &str) -> String {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "x86" => "386",
        a => a,
    };
    if cfg!(windows) {
        format!("teleport-v{ver}-windows-amd64-bin.zip")
    } else {
        let os = if cfg!(target_os = "macos") { "darwin" } else { "linux" };
        format!("teleport-v{ver}-{os}-{arch}-bin.tar.gz")
    }
}

/// tsh for the cluster at `proxy`, downloaded on first use of its version.
pub async fn tsh(proxy: &str, log: &Logger) -> Result<(PathBuf, String), String> {
    let ver = cluster_version(proxy).await?;
    let (exe_rel, member) = layout();
    let dir = root()?.join(&ver);
    let exe = dir.join(exe_rel);
    if exe.is_file() {
        return Ok((exe, ver));
    }
    static DOWNLOADING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = DOWNLOADING.lock().await;
    if exe.is_file() {
        return Ok((exe, ver));
    }
    let name = archive(&ver);
    let tmp = root()?.join(format!(".download-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let res = async {
        let url = format!("https://cdn.teleport.dev/{name}");
        log(format!("Downloading tsh {ver} ({url}), once per Teleport version"));
        let resp = reqwest::get(&url).await.and_then(|r| r.error_for_status()).map_err(|e| format!("Download tsh {ver}: {e}"))?;
        let total = resp.content_length().unwrap_or(0);
        let file = tmp.join(&name);
        let mut out = tokio::fs::File::create(&file).await.map_err(|e| e.to_string())?;
        let (mut got, mut shown) = (0u64, 0u64);
        let mut body = resp.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|e| format!("Download tsh {ver}: {e}"))?;
            out.write_all(&chunk).await.map_err(|e| e.to_string())?;
            got += chunk.len() as u64;
            if total > 0 && got * 10 / total > shown {
                shown = got * 10 / total;
                log(format!("Downloading tsh {ver}: {}%", shown * 10));
            }
        }
        out.flush().await.map_err(|e| e.to_string())?;
        drop(out);
        log(format!("Unpacking tsh {ver}"));
        let st = Command::new("tar").arg("-xf").arg(&file).arg("-C").arg(&tmp).arg(member).status().await.map_err(|e| format!("tar: {e}"))?;
        if !st.success() {
            return Err(format!("Could not unpack {name} (tar exit {st})"));
        }
        let top = member.rsplit('/').next().unwrap_or(member);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        std::fs::rename(tmp.join(member), dir.join(top)).map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;
    let _ = std::fs::remove_dir_all(&tmp);
    res?;
    log(format!("tsh {ver} ready at {}", exe.display()));
    Ok((exe, ver))
}

/// tsh's key and certificate for `user` at `proxy` (layout of tsh v12+), with the certificate's expiry.
fn creds_paths(proxy: &str, user: &str) -> Option<(PathBuf, PathBuf)> {
    let home = std::env::var_os("TELEPORT_HOME").map(PathBuf::from).or_else(|| dirs::home_dir().map(|h| h.join(".tsh")))?;
    let dir = home.join("keys").join(proxy_host(proxy));
    let key = dir.join(user);
    let certs = dir.join(format!("{user}-ssh"));
    // The root cluster's certificate; its name is usually the proxy's.
    let preferred = certs.join(format!("{}-cert.pub", proxy_host(proxy)));
    let found = || std::fs::read_dir(&certs).ok()?.flatten().map(|e| e.path()).find(|p| p.to_string_lossy().ends_with("-cert.pub"));
    let cert = if preferred.is_file() { preferred } else { found().unwrap_or(preferred) };
    Some((key, cert))
}

/// Unix seconds the login of `user` at `proxy` is valid until (None: not logged in).
pub fn valid_until(proxy: &str, user: &str) -> Option<u64> {
    let (_, cert) = creds_paths(proxy, user)?;
    russh::keys::Certificate::read_file(&cert).ok().map(|c| c.valid_before())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Key and certificate of a current login, or a LOGIN_REQUIRED error.
pub fn creds(proxy: &str, user: &str) -> Result<(russh::keys::PrivateKey, russh::keys::Certificate), String> {
    let login = || format!("{LOGIN_REQUIRED}: log in to Teleport ({} as {user})", proxy_host(proxy));
    let (key, cert) = creds_paths(proxy, user).ok_or_else(login)?;
    let cert = russh::keys::Certificate::read_file(&cert).map_err(|_| login())?;
    if cert.valid_before() <= now_secs() + 30 {
        return Err(format!("{LOGIN_REQUIRED}: the Teleport login has expired ({} as {user})", proxy_host(proxy)));
    }
    let pem = std::fs::read_to_string(&key).map_err(|_| login())?;
    let key = russh::keys::decode_secret_key(&pem, None).map_err(|e| format!("Teleport key {}: {e}", key.display()))?;
    Ok((key, cert))
}

/// Fingerprints of the host CAs tsh trusts (`@cert-authority` lines of its known_hosts, written at login).
fn host_cas() -> Vec<russh::keys::ssh_key::Fingerprint> {
    let Some(home) = std::env::var_os("TELEPORT_HOME").map(PathBuf::from).or_else(|| dirs::home_dir().map(|h| h.join(".tsh"))) else { return Vec::new() };
    let text = std::fs::read_to_string(home.join("known_hosts")).unwrap_or_default();
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            (f.len() >= 4 && f[0] == "@cert-authority").then(|| russh::keys::PublicKey::from_openssh(&format!("{} {}", f[2], f[3])).ok())?
        })
        .map(|k| k.fingerprint(russh::keys::HashAlg::Sha256))
        .collect()
}

/// A Teleport node proves itself with a host certificate from the cluster's CA (not trust on first use:
/// the node names also resolve to the proxy in DNS, so a plain SSH attempt would have pinned the wrong key).
pub fn check_host_cert(c: &russh::keys::Certificate, node: &str) -> Result<(), String> {
    let cas = host_cas();
    if cas.is_empty() {
        return Err(format!("{LOGIN_REQUIRED}: no Teleport host CA on this computer yet (log in to Teleport)"));
    }
    if c.cert_type() != russh::keys::ssh_key::certificate::CertType::Host {
        return Err("Teleport node presented a user certificate as its host key".into());
    }
    c.validate(cas.iter()).map_err(|e| format!("Teleport node host certificate not valid for this cluster: {e}"))?;
    let short = node.split('.').next().unwrap_or(node);
    let p = c.valid_principals();
    if !p.is_empty() && !p.iter().any(|x| x == node || x == short) {
        return Err(format!("Teleport host certificate is for {}, not {node}", p.join(", ")));
    }
    Ok(())
}

fn command(tsh: &Path) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(tsh);
    #[cfg(windows)]
    c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    c
}

/// `tsh login` arguments for the host (run in a terminal: it asks for the password and OTP).
pub fn login_args(host: &Host) -> Vec<String> {
    vec!["login".into(), format!("--proxy={}", proxy_addr(&host.teleport_proxy)), format!("--user={}", user(host))]
}

/// The host's saved Teleport password, typed once at `tsh login`'s password prompt (None: no
/// password saved, ask as before). Only the OTP code is then still typed by hand.
pub fn login_auto_answer(host: &Host) -> Option<crate::local::AutoAnswer> {
    if host.teleport_password.is_empty() {
        return None;
    }
    let mut answer = host.teleport_password.as_bytes().to_vec();
    answer.push(b'\r');
    Some(crate::local::AutoAnswer { prompt: b"password for teleport user".to_vec(), answer })
}

pub type Stream = tokio::io::Join<ChildStdout, ChildStdin>;

/// `tsh proxy ssh login@node`: a byte stream to the node's SSH server. The child dies with it.
pub fn open(tsh: &Path, host: &Host, log: &Logger) -> Result<(Child, Stream), String> {
    let mut child = command(tsh)
        .args(["proxy", "ssh", &format!("--proxy={}", proxy_addr(&host.teleport_proxy)), &format!("--user={}", user(host))])
        .arg(format!("{}@{}", host.username.trim(), host.address.trim()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("tsh: {e}"))?;
    if let Some(err) = child.stderr.take() {
        let log = log.clone();
        tokio::spawn(async move {
            let mut lines = tokio::io::BufReader::new(err).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                if !l.trim().is_empty() {
                    log(format!("tsh: {l}"));
                }
            }
        });
    }
    let stream = tokio::io::join(child.stdout.take().unwrap(), child.stdin.take().unwrap());
    Ok((child, stream))
}

/// OpenSSH config for the host (VS Code Remote-SSH, plain ssh), using this app's tsh.
pub fn ssh_config(tsh: &Path, host: &Host) -> String {
    let (key, cert) = creds_paths(&host.teleport_proxy, &user(host)).unwrap_or_default();
    let cluster = cert.file_name().map(|f| f.to_string_lossy().trim_end_matches("-cert.pub").to_string()).unwrap_or_default();
    let known = cert.ancestors().nth(4).map(|h| h.join("known_hosts")).unwrap_or_default();
    let name = if host.name.trim().is_empty() { host.address.trim() } else { host.name.trim() };
    let alias: String = name.chars().map(|c| if c.is_whitespace() { '-' } else { c }).collect();
    format!(
        // `node.cluster` matches the cluster CA in tsh's known_hosts; tsh strips the suffix again.
        "Host {alias}\n    HostName {}.{cluster}\n    User {}\n    ProxyCommand \"{}\" proxy ssh --cluster={cluster} --proxy={} --user={} %r@%h\n    IdentityFile \"{}\"\n    CertificateFile \"{}\"\n    UserKnownHostsFile \"{}\"\n",
        host.address.trim().trim_end_matches(&format!(".{cluster}")),
        host.username.trim(),
        tsh.display(),
        proxy_addr(&host.teleport_proxy),
        user(host),
        key.display(),
        cert.display(),
        known.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        assert_eq!(proxy_addr("teleport.example.com"), "teleport.example.com:443");
        assert_eq!(proxy_addr("https://teleport.example.com:3080/"), "teleport.example.com:3080");
        assert_eq!(proxy_host("teleport.example.com:3080"), "teleport.example.com");
    }

    /// Against a real cluster with a current login: `KERMIUS_TEST_TELEPORT="proxy|user|login|node" cargo test teleport_e2e`
    #[tokio::test]
    async fn teleport_e2e() {
        let Ok(cfg) = std::env::var("KERMIUS_TEST_TELEPORT") else { return };
        let [proxy, tuser, login, node] = cfg.split('|').collect::<Vec<_>>()[..] else { panic!("bad KERMIUS_TEST_TELEPORT") };
        let dir = std::env::temp_dir().join(format!("kermius-tp-test-{}", uuid::Uuid::new_v4()));
        let store = std::sync::Arc::new(crate::store::Store::open(dir).unwrap());
        let host = Host { address: node.into(), port: 22, username: login.into(), teleport_proxy: proxy.into(), teleport_user: tuser.into(), ..Default::default() };
        // A key pinned by an earlier plain-SSH attempt (node names resolve to the proxy) must not matter.
        store.state.lock().vault.known_hosts.push(crate::model::KnownHost { id: crate::ssh::known_id(&host), fingerprint: "SHA256:proxy-key".into(), updated_at: 0 });
        let logs = std::sync::Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
        let l = logs.clone();
        let res = crate::ssh::connect(store, &host, std::sync::Arc::new(move |m| l.lock().push(m))).await;
        println!("{}", logs.lock().join("\n"));
        let h = res.unwrap();
        let mut ch = h.channel_open_session().await.unwrap();
        ch.exec(true, "hostname").await.unwrap();
        let mut out = Vec::new();
        while let Some(m) = ch.wait().await {
            if let russh::ChannelMsg::Data { data } = m {
                out.extend_from_slice(&data);
            }
        }
        let short = node.split('.').next().unwrap();
        assert_eq!(String::from_utf8_lossy(&out).trim(), short);
        assert!(valid_until(proxy, tuser).unwrap() > now_secs());

        let (tsh, _) = tsh(proxy, &crate::ssh::no_log()).await.unwrap();
        let conf = std::env::temp_dir().join(format!("kermius-tp-{}.conf", uuid::Uuid::new_v4()));
        std::fs::write(&conf, ssh_config(&tsh, &host)).unwrap();
        println!("{}", std::fs::read_to_string(&conf).unwrap());
        let out = std::process::Command::new("ssh").args(["-F", conf.to_str().unwrap(), "-o", "BatchMode=yes", node, "hostname"]).output().unwrap();
        let _ = std::fs::remove_file(&conf);
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), short, "{}", String::from_utf8_lossy(&out.stderr));
    }

    /// Teleport nodes send a keepalive with a payload every 5 minutes; upstream russh dropped the
    /// connection on it (patched in vendor/russh). Takes 7 minutes:
    /// `KERMIUS_TEST_TELEPORT_LONG="proxy|user|login|node" cargo test teleport_survives_node_keepalive`
    #[tokio::test]
    async fn teleport_survives_node_keepalive() {
        let Ok(cfg) = std::env::var("KERMIUS_TEST_TELEPORT_LONG") else { return };
        let [proxy, tuser, login, node] = cfg.split('|').collect::<Vec<_>>()[..] else { panic!("bad KERMIUS_TEST_TELEPORT_LONG") };
        let dir = std::env::temp_dir().join(format!("kermius-tp-test-{}", uuid::Uuid::new_v4()));
        let store = std::sync::Arc::new(crate::store::Store::open(dir).unwrap());
        let host = Host { address: node.into(), port: 22, username: login.into(), teleport_proxy: proxy.into(), teleport_user: tuser.into(), ..Default::default() };
        let h = crate::ssh::connect(store, &host, crate::ssh::no_log()).await.unwrap();
        let mut ch = h.channel_open_session().await.unwrap();
        ch.exec(true, "sleep 420; echo SURVIVED").await.unwrap();
        let mut out = Vec::new();
        while let Some(m) = ch.wait().await {
            if let russh::ChannelMsg::Data { data } = m {
                out.extend_from_slice(&data);
            }
        }
        assert_eq!(String::from_utf8_lossy(&out).trim(), "SURVIVED");
    }
}
