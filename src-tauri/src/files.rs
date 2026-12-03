//! SFTP browsing and file transfers (SFTP or rsync over a Kermius SSH bridge).
use crate::model::Host;
use crate::ssh::{self, Client};
use crate::store::Store;
use parking_lot::Mutex;
use russh::client::Handle;
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::ipc::Channel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_link: bool,
    pub size: u64,
    /// Seconds since epoch.
    pub mtime: u64,
}

fn sort(mut v: Vec<Entry>) -> Vec<Entry> {
    v.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    v
}

pub struct Remote {
    _handle: Handle<Client>,
    sftp: SftpSession,
    host: Host,
}

#[derive(Default)]
pub struct Files {
    remotes: Mutex<HashMap<String, Arc<Remote>>>,
    transfers: Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
}

fn e<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") }
}

impl Files {
    fn get(&self, id: &str) -> Result<Arc<Remote>, String> {
        self.remotes.lock().get(id).cloned().ok_or_else(|| "SFTP session closed".into())
    }

    pub async fn open(&self, store: Arc<Store>, host: Host) -> Result<String, String> {
        let handle = ssh::connect(store, &host, ssh::no_log()).await?;
        let mut ch = handle.channel_open_session().await.map_err(e)?;
        ch.request_subsystem(true, "sftp").await.map_err(e)?;
        loop {
            match ch.wait().await {
                Some(russh::ChannelMsg::Success) => break,
                Some(russh::ChannelMsg::Failure) | None => return Err("SFTP is not enabled on this server".into()),
                _ => {}
            }
        }
        let sftp = SftpSession::new(ch.into_stream()).await.map_err(|err| format!("SFTP: {err}"))?;
        let id = uuid::Uuid::new_v4().to_string();
        self.remotes.lock().insert(id.clone(), Arc::new(Remote { _handle: handle, sftp, host }));
        Ok(id)
    }

    pub fn close(&self, id: &str) {
        self.remotes.lock().remove(id);
    }

    pub async fn home(&self, id: &str) -> Result<String, String> {
        self.get(id)?.sftp.canonicalize(".").await.map_err(e)
    }

    pub async fn list(&self, id: &str, path: &str) -> Result<Vec<Entry>, String> {
        let r = self.get(id)?;
        let dir = r.sftp.read_dir(path).await.map_err(e)?;
        let mut out = Vec::new();
        for d in dir {
            let name = d.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let m = d.metadata();
            let mut is_dir = m.is_dir();
            let is_link = m.is_symlink();
            let full = join(path, &name);
            if is_link {
                // Follow links so linked directories can be opened.
                if let Ok(t) = r.sftp.metadata(full.clone()).await {
                    is_dir = t.is_dir();
                }
            }
            out.push(Entry { name, path: full, is_dir, is_link, size: m.size.unwrap_or(0), mtime: m.mtime.unwrap_or(0) as u64 });
        }
        Ok(sort(out))
    }

    pub async fn mkdir(&self, id: &str, path: &str) -> Result<(), String> {
        self.get(id)?.sftp.create_dir(path).await.map_err(e)
    }

    pub async fn rename(&self, id: &str, from: &str, to: &str) -> Result<(), String> {
        self.get(id)?.sftp.rename(from, to).await.map_err(e)
    }

    pub async fn remove(&self, id: &str, path: &str) -> Result<(), String> {
        let r = self.get(id)?;
        remove_remote(&r.sftp, path.to_string()).await
    }
}

/// Recursive delete (does not follow symlinks).
fn remove_remote(sftp: &SftpSession, path: String) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + '_>> {
    Box::pin(async move {
        let meta = sftp.symlink_metadata(path.clone()).await.map_err(e)?;
        if meta.is_dir() {
            for d in sftp.read_dir(path.clone()).await.map_err(e)? {
                let name = d.file_name();
                if name != "." && name != ".." {
                    remove_remote(sftp, join(&path, &name)).await?;
                }
            }
            sftp.remove_dir(path).await.map_err(e)
        } else {
            sftp.remove_file(path).await.map_err(e)
        }
    })
}

// ---------- local filesystem ----------

pub fn local_home() -> String {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")).to_string_lossy().into_owned()
}

pub fn local_list(path: &str) -> Result<Vec<Entry>, String> {
    let mut out = Vec::new();
    for d in std::fs::read_dir(path).map_err(e)? {
        let d = d.map_err(e)?;
        let p = d.path();
        let link = d.file_type().map(|t| t.is_symlink()).unwrap_or(false);
        let meta = std::fs::metadata(&p).or_else(|_| d.metadata());
        let (is_dir, size, mtime) = match meta {
            Ok(m) => (
                m.is_dir(),
                m.len(),
                m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0),
            ),
            Err(_) => (false, 0, 0),
        };
        out.push(Entry { name: d.file_name().to_string_lossy().into_owned(), path: p.to_string_lossy().into_owned(), is_dir, is_link: link, size, mtime });
    }
    Ok(sort(out))
}

pub fn local_mkdir(path: &str) -> Result<(), String> {
    std::fs::create_dir(path).map_err(e)
}

pub fn local_rename(from: &str, to: &str) -> Result<(), String> {
    std::fs::rename(from, to).map_err(e)
}

pub fn local_remove(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if p.is_dir() && !p.is_symlink() { std::fs::remove_dir_all(p) } else { std::fs::remove_file(p) }.map_err(e)
}

// ---------- transfers ----------

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Upload,
    Download,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Sftp,
    Rsync,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    Progress { done: u64, total: u64, file: String },
    Done,
    Error { message: String },
}

/// The rsync to run. GUI apps on macOS don't get Homebrew's PATH, so check its usual spots first.
pub fn rsync_bin() -> std::path::PathBuf {
    #[cfg(target_os = "macos")]
    for p in ["/opt/homebrew/bin/rsync", "/usr/local/bin/rsync"] {
        if std::path::Path::new(p).is_file() {
            return p.into();
        }
    }
    "rsync".into()
}

/// rsync 3.1+ is needed (`--info=progress2`); macOS ships 2.6.9 or openrsync.
pub fn rsync_available() -> bool {
    if cfg!(windows) {
        return false;
    }
    let Ok(out) = std::process::Command::new(rsync_bin()).arg("--version").output() else { return false };
    rsync_version_ok(&String::from_utf8_lossy(&out.stdout))
}

fn rsync_version_ok(version_output: &str) -> bool {
    let first = version_output.lines().next().unwrap_or("");
    if !first.starts_with("rsync ") {
        return false;
    }
    let v = first.split_whitespace().skip_while(|w| *w != "version").nth(1).unwrap_or("");
    let mut nums = v.split('.').map(|n| n.parse::<u32>().unwrap_or(0));
    (nums.next().unwrap_or(0), nums.next().unwrap_or(0)) >= (3, 1)
}

#[cfg(test)]
mod version_tests {
    #[test]
    fn rsync_versions() {
        assert!(super::rsync_version_ok("rsync  version 3.2.7  protocol version 31\n"));
        assert!(!super::rsync_version_ok("rsync  version 2.6.9  protocol version 29\n"));
        assert!(!super::rsync_version_ok("openrsync: protocol version 29\n"));
    }
}

impl Files {
    #[allow(clippy::too_many_arguments)]
    pub fn transfer(
        self: &Arc<Self>,
        id: &str,
        dir: Direction,
        mode: Mode,
        sources: Vec<String>,
        dest: String,
        events: Channel<Event>,
    ) -> Result<String, String> {
        let r = self.get(id)?;
        let tid = uuid::Uuid::new_v4().to_string();
        let (me, key) = (self.clone(), tid.clone());
        let task = tauri::async_runtime::spawn(async move {
            let result = match mode {
                Mode::Sftp => sftp_copy(&r.sftp, dir, &sources, &dest, &events).await,
                Mode::Rsync => rsync_copy(&r.host, dir, &sources, &dest, &events).await,
            };
            let _ = events.send(match result {
                Ok(()) => Event::Done,
                Err(message) => Event::Error { message },
            });
            me.transfers.lock().remove(&key);
        });
        self.transfers.lock().insert(tid.clone(), task);
        Ok(tid)
    }

    pub fn cancel(&self, tid: &str) {
        if let Some(t) = self.transfers.lock().remove(tid) {
            t.abort();
        }
    }
}

/// (source, destination, size) for every file; directories are created up front.
async fn plan_upload(sftp: &SftpSession, sources: &[String], dest: &str) -> Result<Vec<(String, String, u64)>, String> {
    let mut files = Vec::new();
    let mut stack: Vec<(PathBuf, String)> = sources.iter().map(|s| {
        let p = PathBuf::from(s);
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        (p, join(dest, &name))
    }).collect();
    while let Some((local, remote)) = stack.pop() {
        let meta = std::fs::metadata(&local).map_err(e)?;
        if meta.is_dir() {
            if !sftp.try_exists(remote.clone()).await.unwrap_or(false) {
                sftp.create_dir(remote.clone()).await.map_err(e)?;
            }
            for d in std::fs::read_dir(&local).map_err(e)? {
                let d = d.map_err(e)?;
                stack.push((d.path(), join(&remote, &d.file_name().to_string_lossy())));
            }
        } else {
            files.push((local.to_string_lossy().into_owned(), remote, meta.len()));
        }
    }
    Ok(files)
}

fn plan_download<'a>(
    sftp: &'a SftpSession,
    remote: String,
    local: PathBuf,
    out: &'a mut Vec<(String, String, u64)>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        let meta = sftp.metadata(remote.clone()).await.map_err(e)?;
        if meta.is_dir() {
            std::fs::create_dir_all(&local).map_err(e)?;
            for d in sftp.read_dir(remote.clone()).await.map_err(e)? {
                let name = d.file_name();
                if name != "." && name != ".." {
                    plan_download(sftp, join(&remote, &name), local.join(&name), out).await?;
                }
            }
        } else {
            out.push((remote, local.to_string_lossy().into_owned(), meta.size.unwrap_or(0)));
        }
        Ok(())
    })
}

async fn sftp_copy(sftp: &SftpSession, dir: Direction, sources: &[String], dest: &str, events: &Channel<Event>) -> Result<(), String> {
    let files = match dir {
        Direction::Upload => plan_upload(sftp, sources, dest).await?,
        Direction::Download => {
            let mut out = Vec::new();
            for s in sources {
                let name = s.trim_end_matches('/').rsplit('/').next().unwrap_or("file").to_string();
                plan_download(sftp, s.clone(), Path::new(dest).join(name), &mut out).await?;
            }
            out
        }
    };
    let total: u64 = files.iter().map(|f| f.2).sum();
    let mut done = 0u64;
    let mut last = std::time::Instant::now();
    let mut buf = vec![0u8; 256 * 1024];
    for (src, dst, _) in &files {
        let name = src.rsplit(['/', '\\']).next().unwrap_or(src).to_string();
        let _ = events.send(Event::Progress { done, total, file: name.clone() });
        match dir {
            Direction::Upload => {
                let mut input = tokio::fs::File::open(src).await.map_err(e)?;
                let mut output = sftp.create(dst.clone()).await.map_err(e)?;
                loop {
                    let n = input.read(&mut buf).await.map_err(e)?;
                    if n == 0 {
                        break;
                    }
                    output.write_all(&buf[..n]).await.map_err(e)?;
                    done += n as u64;
                    if last.elapsed().as_millis() > 150 {
                        last = std::time::Instant::now();
                        let _ = events.send(Event::Progress { done, total, file: name.clone() });
                    }
                }
                output.shutdown().await.map_err(e)?;
            }
            Direction::Download => {
                let mut input = sftp.open(src.clone()).await.map_err(e)?;
                let mut output = tokio::fs::File::create(dst).await.map_err(e)?;
                loop {
                    let n = input.read(&mut buf).await.map_err(e)?;
                    if n == 0 {
                        break;
                    }
                    output.write_all(&buf[..n]).await.map_err(e)?;
                    done += n as u64;
                    if last.elapsed().as_millis() > 150 {
                        last = std::time::Instant::now();
                        let _ = events.send(Event::Progress { done, total, file: name.clone() });
                    }
                }
                output.flush().await.map_err(e)?;
            }
        }
    }
    let _ = events.send(Event::Progress { done: total, total, file: String::new() });
    Ok(())
}

/// rsync `-e` value that tunnels through `kermius --ssh-bridge`, reusing the vault's credentials.
pub fn bridge_shell(host_id: &str) -> Result<String, String> {
    // KERMIUS_BRIDGE_EXE: tests run from a test binary, so they point at the real app binary.
    let exe = match std::env::var_os("KERMIUS_BRIDGE_EXE") {
        Some(p) => PathBuf::from(p),
        None => std::env::current_exe().map_err(e)?,
    };
    Ok(format!("'{}' --ssh-bridge {}", exe.to_string_lossy().replace('\'', r"'\''"), host_id))
}

/// Run rsync (with `--info=progress2` in `args`), reporting (bytes done, estimated total; 0 = not known yet).
/// Returns rsync's other stdout lines (itemized changes, --stats).
/// Kills rsync's whole process group (rsync plus its ssh children) when the transfer is dropped
/// (paused, deleted, app exit), so nothing keeps writing into the destination.
struct KillGroup(Option<u32>);

impl Drop for KillGroup {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.0 {
            unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
        }
    }
}

/// Runs rsync. `progress` gets (done, total) bytes; `on_line` gets every other stdout line.
/// rsync processes from an earlier Kermius that died mid-transfer (macOS has no parent-death signal):
/// orphans (parent 1) whose command line runs this executable as `--ssh-bridge`. Killed at start.
#[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
pub fn kill_orphan_rsyncs() {
    let Ok(exe) = std::env::current_exe() else { return };
    let exe = exe.to_string_lossy().into_owned();
    let Ok(out) = std::process::Command::new("ps").args(["-A", "-o", "pid=,ppid=,command="]).output() else { return };
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let mut f = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (f.next().and_then(|p| p.parse::<i32>().ok()), f.next()) else { continue };
        let cmd = f.collect::<Vec<_>>().join(" ");
        let ours = cmd.contains("--ssh-bridge") && cmd.contains(&exe);
        if ppid == "1" && ours && (cmd.starts_with("rsync") || cmd.contains("/rsync ") || cmd.starts_with(&exe)) {
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    }
}

/// `systemd-run --user --scope` works here (a Linux desktop with a systemd user session).
/// Processes started through it get a cgroup of their own, so their memory and page cache are
/// not charged to Kermius and systemd-oomd under pressure kills only them, not the whole app.
#[cfg(target_os = "linux")]
pub fn own_scope_available() -> bool {
    static OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OK.get_or_init(|| {
        std::process::Command::new("systemd-run")
            .args(["--user", "--scope", "--quiet", "--collect", "true"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    })
}

/// Prefix that starts a program in its own scope (empty where that is not available).
#[cfg(target_os = "linux")]
pub fn own_scope_prefix(unit: &str) -> Vec<String> {
    if !own_scope_available() {
        return Vec::new();
    }
    let name = format!("--unit={unit}-{}", uuid::Uuid::new_v4().simple());
    ["systemd-run", "--user", "--scope", "--quiet", "--collect", name.as_str(), "--"].map(String::from).to_vec()
}

pub async fn run_rsync(args: Vec<String>, progress: impl Fn(u64, u64) + Send, on_line: impl Fn(&str) + Send) -> Result<String, String> {
    // Linux: rsync's page cache (often many GB) goes to its own scope, see `own_scope_prefix`.
    #[cfg(target_os = "linux")]
    let prefix = own_scope_prefix("kermius-rsync");
    #[cfg(not(target_os = "linux"))]
    let prefix: Vec<String> = Vec::new();
    let mut cmd = match prefix.split_first() {
        Some((first, rest)) => {
            let mut c = tokio::process::Command::new(first);
            c.args(rest).arg(rsync_bin());
            c
        }
        None => tokio::process::Command::new(rsync_bin()),
    };
    cmd.args(&args);
    // A group of its own, so the group can be killed together with rsync's children.
    #[cfg(unix)]
    cmd.process_group(0);
    // If Kermius exits mid-transfer, rsync must stop too (else a restarted app could run a second copy).
    #[cfg(target_os = "linux")]
    unsafe {
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        });
    }
    // C locale: progress numbers use "," separators regardless of the user's locale.
    cmd.env("LC_ALL", "C").stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|err| format!("rsync: {err}"))?;
    let group = KillGroup(child.id());
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let err_task = tokio::spawn(async move {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s).await;
        s
    });
    // progress2 lines: "  12,345,678  42%   10.5MB/s    0:00:03 ..." separated by \r
    let (mut pending, mut out) = (String::new(), String::new());
    // rsync prints a progress line per folder too: tens of thousands per second would flood the UI.
    let mut last = std::time::Instant::now() - std::time::Duration::from_secs(1);
    // "ir-chk" (still listing files: the percentage is of a partial total) until "to-chk"; other lines carry neither.
    let mut listing = false;
    let mut chunk = [0u8; 4096];
    loop {
        let n = stdout.read(&mut chunk).await.map_err(e)?;
        if n == 0 {
            break;
        }
        pending.push_str(&String::from_utf8_lossy(&chunk[..n]));
        while let Some(i) = pending.find(['\r', '\n']) {
            let line: String = pending.drain(..=i).collect();
            if line.contains("ir-chk") {
                listing = true;
            } else if line.contains("to-chk") {
                listing = false;
            }
            let mut parts = line.split_whitespace();
            if let (Some(bytes), Some(pct)) = (parts.next(), parts.next()) {
                if let (Ok(b), Some(p)) = (bytes.replace(',', "").parse::<u64>(), pct.strip_suffix('%').and_then(|p| p.parse::<u64>().ok())) {
                    if last.elapsed() >= std::time::Duration::from_millis(250) {
                        last = std::time::Instant::now();
                        let total = if p > 0 && !listing { (b * 100 / p).max(b) } else { 0 };
                        progress(b, total);
                    }
                    continue;
                }
            }
            on_line(line.trim_end());
            if line.ends_with('\n') {
                out.push_str(&line);
            }
        }
    }
    let status = child.wait().await.map_err(e)?;
    // rsync is done; its children must be gone too, so a finished run leaves nothing behind.
    drop(group);
    let errors = err_task.await.unwrap_or_default();
    // Files that vanish mid-run (build output, temp files) are retried by the next run, not failures.
    if status.success() || (matches!(status.code(), Some(23 | 24)) && only_vanished(&errors)) {
        Ok(out)
    } else {
        Err(rsync_error(&errors))
    }
}

/// True when every rsync error is a file that disappeared before it could be read.
fn only_vanished(stderr: &str) -> bool {
    let mut any = false;
    for l in stderr.lines().map(str::trim).filter(|l| l.starts_with("rsync")) {
        if l.starts_with("rsync error:") {
            continue;
        }
        if l.contains("vanished") || (l.contains("link_stat") && l.contains("No such file or directory")) {
            any = true;
        } else {
            return false;
        }
    }
    any
}

/// Readable rsync failure: "N items failed: <first error>" plus every error line (one per line).
fn rsync_error(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let items: Vec<&str> = lines.iter().copied().filter(|l| l.starts_with("rsync:") || l.starts_with("rsync warning:") || l.starts_with("kermius:")).collect();
    let Some(first) = items.first() else {
        return lines.last().copied().unwrap_or("rsync failed").to_string();
    };
    if items.iter().any(|l| l.contains("No space left on device")) {
        let mut msg = "Destination disk is full: free some space, the next run resumes from the partial files".to_string();
        for l in items.iter().take(200) {
            msg.push('\n');
            msg.push_str(l);
        }
        return msg;
    }
    let hint = if items.iter().any(|l| l.contains("Invalid argument (22)")) {
        " (names with : ? * \" < > | are not allowed on NTFS/exFAT/FAT disks)"
    } else if items.iter().any(|l| l.contains("Permission denied (13)")) {
        " (no permission to read or write some files)"
    } else {
        ""
    };
    let mut msg = format!("{} item{} failed{hint}: {first}", items.len(), if items.len() == 1 { "" } else { "s" });
    for l in items.iter().skip(1).take(200) {
        msg.push('\n');
        msg.push_str(l);
    }
    msg
}

#[cfg(test)]
mod vanished_tests {
    #[test]
    fn only_vanished_is_not_a_failure() {
        let churn = "rsync: [sender] link_stat \"/x/target/a.rlib\" failed: No such file or directory (2)\nrsync warning: some files vanished before they could be transferred (code 24) at main.c(1356) [sender=3.2.7]\nrsync error: some files/attrs were not transferred (see previous errors) (code 23)\n";
        assert!(super::only_vanished(churn));
        assert!(!super::only_vanished("rsync: [receiver] write failed on \"/x/a\": Permission denied (13)\n"));
        assert!(!super::only_vanished("rsync: [sender] link_stat \"/x\" failed: No such file or directory (2)\nrsync: [receiver] mkstemp failed: Permission denied (13)\n"));
    }
}

#[cfg(test)]
mod rsync_error_tests {
    #[test]
    fn summarises_and_keeps_details() {
        let err = "rsync: [receiver] mkstemp \"/mnt/x/a:b\" failed: Invalid argument (22)\nrsync: [receiver] mkstemp \"/mnt/x/c?d\" failed: Invalid argument (22)\nrsync error: some files/attrs were not transferred (see previous errors) (code 23)\n";
        let m = super::rsync_error(err);
        assert!(m.starts_with("2 items failed (names with"), "{m}");
        assert_eq!(m.lines().count(), 2);
        assert_eq!(super::rsync_error("rsync error: boom (code 5)"), "rsync error: boom (code 5)");
        let full = "rsync: [receiver] write failed on \"/mnt/x/a\": No space left on device (28)\nrsync error: error in file IO (code 11)\n";
        let m = super::rsync_error(full);
        assert!(m.starts_with("Destination disk is full"), "{m}");
        assert_eq!(m.lines().count(), 2);
    }
}

async fn rsync_copy(host: &Host, dir: Direction, sources: &[String], dest: &str, events: &Channel<Event>) -> Result<(), String> {
    let mut args: Vec<String> =
        ["-a", "-s", "--partial", "--info=progress2", "--no-inc-recursive", "-e"].map(String::from).to_vec();
    args.push(bridge_shell(&host.id)?);
    match dir {
        Direction::Upload => {
            args.extend(sources.iter().cloned());
            args.push(format!("kermius:{}/", dest.trim_end_matches('/')));
        }
        Direction::Download => {
            args.extend(sources.iter().map(|s| format!("kermius:{}", s.trim_end_matches('/'))));
            args.push(format!("{}/", dest.trim_end_matches('/')));
        }
    }
    run_rsync(
        args,
        |done, total| {
            let _ = events.send(Event::Progress { done, total, file: String::new() });
        },
        |_| {},
    )
    .await
    .map(|_| ())
}

/// `kermius --ssh-bridge <host id> <ignored host> <command...>`: act as rsync's remote shell.
pub async fn ssh_bridge(store: Arc<Store>, host: Host, command: String) -> Result<u32, String> {
    // rsync may hand us non-blocking pipes; a full pipe would then fail with EAGAIN instead of waiting.
    #[cfg(unix)]
    for fd in [0, 1] {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags >= 0 {
                libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK);
            }
        }
    }
    let handle = ssh::connect(store, &host, ssh::no_log()).await?;
    pump(&handle, command, tokio::io::stdin(), tokio::io::stdout()).await
}

/// Most remote output the bridge holds while its reader (rsync) is busy writing to it.
const BRIDGE_BUFFER: usize = 64 << 20;

/// Runs `command` and joins its stdin/stdout to `input`/`output`; returns the exit status.
async fn pump(
    handle: &Handle<Client>,
    command: String,
    input: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    mut output: impl tokio::io::AsyncWrite + Unpin + Send + 'static,
) -> Result<u32, String> {
    use russh::ChannelMsg;
    let ch = handle.channel_open_session().await.map_err(e)?;
    ch.exec(true, command).await.map_err(e)?;
    let (mut read, write) = ch.split();
    let sender = tokio::spawn(async move {
        let _ = write.data(input).await;
        let _ = write.eof().await;
    });
    // Output goes through its own task: a reader stuck on a full stdout stalls russh's whole session
    // (it stops taking window adjusts), so input stops too and rsync, waiting to write, never reads: deadlock.
    let room = Arc::new(tokio::sync::Semaphore::new(BRIDGE_BUFFER));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(Vec<u8>, tokio::sync::OwnedSemaphorePermit)>();
    let writer = tokio::spawn(async move {
        while let Some((data, _room)) = rx.recv().await {
            output.write_all(&data).await?;
            output.flush().await?;
        }
        Ok::<_, std::io::Error>(())
    });
    let mut err = tokio::io::stderr();
    let mut code = 0;
    while let Some(msg) = read.wait().await {
        match msg {
            ChannelMsg::Data { data } => {
                let permit = room.clone().acquire_many_owned(data.len().min(BRIDGE_BUFFER) as u32).await.map_err(e)?;
                if tx.send((data.into(), permit)).is_err() {
                    break; // the writer failed; its error is returned below
                }
            }
            ChannelMsg::ExtendedData { data, .. } => {
                let _ = err.write_all(&data).await;
            }
            ChannelMsg::ExitStatus { exit_status } => code = exit_status,
            _ => {}
        }
    }
    drop(tx);
    sender.abort();
    writer.await.map_err(e)?.map_err(e)?;
    Ok(code)
}

/// Against a real sshd: `KERMIUS_TEST_SSH="port|user|/path/to/private_key" cargo test files_e2e`
#[cfg(test)]
mod e2e {
    use super::*;

    /// rsync's pattern: it writes a lot before reading what the remote already sent back.
    #[tokio::test]
    async fn bridge_keeps_sending_while_output_waits() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let Ok(cfg) = std::env::var("KERMIUS_TEST_SSH") else { return };
        let [port, user, key] = cfg.split('|').collect::<Vec<_>>()[..] else { panic!("bad KERMIUS_TEST_SSH") };
        let tmp = std::env::temp_dir().join(format!("kermius-bridge-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(Store::open(tmp.join("store")).unwrap());
        let host = Host { address: "127.0.0.1".into(), port: port.parse().unwrap(), username: user.into(), private_key: std::fs::read_to_string(key).unwrap(), ..Default::default() };
        let handle = ssh::connect(store, &host, ssh::no_log()).await.unwrap();
        const N: usize = 8 << 20;
        let (mut to_remote, remote_in) = tokio::io::duplex(64 << 10);
        let (remote_out, mut from_remote) = tokio::io::duplex(64 << 10);
        let cmd = format!("cat <&0 >/dev/null & head -c {N} /dev/zero; wait");
        let bridge = tokio::spawn(async move { pump(&handle, cmd, remote_in, remote_out).await });
        let send = async {
            to_remote.write_all(&vec![7u8; N]).await.unwrap();
            to_remote.shutdown().await.unwrap();
            let mut got = Vec::new();
            from_remote.read_to_end(&mut got).await.unwrap();
            got.len()
        };
        let got = tokio::time::timeout(std::time::Duration::from_secs(30), send).await.expect("bridge deadlocked");
        assert_eq!(got, N);
        assert_eq!(bridge.await.unwrap().unwrap(), 0);
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[tokio::test]
    async fn files_e2e() {
        let Ok(cfg) = std::env::var("KERMIUS_TEST_SSH") else { return };
        let [port, user, key] = cfg.split('|').collect::<Vec<_>>()[..] else { panic!("bad KERMIUS_TEST_SSH") };
        let tmp = std::env::temp_dir().join(format!("kermius-files-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(Store::open(tmp.join("store")).unwrap());
        let host = Host {
            address: "127.0.0.1".into(),
            port: port.parse().unwrap(),
            username: user.into(),
            private_key: std::fs::read_to_string(key).unwrap(),
            ..Default::default()
        };
        let files = Arc::new(Files::default());
        let id = files.open(store, host).await.unwrap();
        assert!(files.home(&id).await.unwrap().starts_with('/'));

        // Local tree: src/a.txt, src/sub/b.bin
        let src = tmp.join("src");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("a.txt"), b"hello").unwrap();
        let big: Vec<u8> = (0..1_000_000u32).map(|i| (i % 253) as u8).collect();
        std::fs::write(src.join("sub/b.bin"), &big).unwrap();
        let remote = tmp.join("remote"); // sshd is local, so this path is also the "remote" side
        files.mkdir(&id, remote.to_str().unwrap()).await.unwrap();

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let ch: Channel<Event> = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(j) = body {
                let _ = tx.send(j);
            }
            Ok(())
        });
        let wait = |rx: &mut tokio::sync::mpsc::UnboundedReceiver<String>| {
            let mut last = String::new();
            while let Ok(m) = rx.try_recv() {
                last = m;
            }
            last
        };
        files.transfer(&id, Direction::Upload, Mode::Sftp, vec![src.to_string_lossy().into()], remote.to_string_lossy().into(), ch.clone()).unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        assert!(wait(&mut rx).contains("done"));
        assert_eq!(std::fs::read(remote.join("src/sub/b.bin")).unwrap(), big);

        let listed = files.list(&id, &remote.join("src").to_string_lossy()).await.unwrap();
        assert_eq!(listed.iter().map(|e| (e.name.as_str(), e.is_dir)).collect::<Vec<_>>(), [("sub", true), ("a.txt", false)]);

        let back = tmp.join("back");
        std::fs::create_dir_all(&back).unwrap();
        files.transfer(&id, Direction::Download, Mode::Sftp, vec![remote.join("src").to_string_lossy().into()], back.to_string_lossy().into(), ch).unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        assert!(wait(&mut rx).contains("done"));
        assert_eq!(std::fs::read(back.join("src/a.txt")).unwrap(), b"hello");

        files.rename(&id, &remote.join("src/a.txt").to_string_lossy(), &remote.join("src/c.txt").to_string_lossy()).await.unwrap();
        files.remove(&id, &remote.join("src").to_string_lossy()).await.unwrap();
        assert!(!remote.join("src").exists());
        std::fs::remove_dir_all(tmp).unwrap();
    }
}

#[cfg(all(test, target_os = "linux"))]
mod rsync_kill_tests {
    use super::*;

    /// Dropping a running transfer must stop rsync (and its group): nothing keeps writing afterwards.
    #[tokio::test]
    async fn dropped_rsync_leaves_no_process() {
        let dir = std::env::temp_dir().join(format!("kermius-rsync-{}", std::process::id()));
        let (src, dst) = (dir.join("src"), dir.join("dst"));
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(&dst).unwrap();
        std::fs::write(src.join("big.bin"), vec![7u8; 200 << 20]).unwrap();
        let args = vec!["-a".to_string(), format!("{}/", src.display()), format!("{}/", dst.display())];
        let run = run_rsync(args, |_, _| {}, |_| {});
        let _ = tokio::time::timeout(std::time::Duration::from_millis(300), run).await;
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let left = std::process::Command::new("pgrep").arg("-f").arg(dst.to_string_lossy().as_ref()).output().unwrap().stdout;
        std::fs::remove_dir_all(&dir).ok();
        assert!(left.is_empty(), "rsync still running: {}", String::from_utf8_lossy(&left));
    }
}
