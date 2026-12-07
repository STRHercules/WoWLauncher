//! Battleforge delivery: pinned multipart media, per-user Setup, and Play.
use super::{copy_or_download, sha256_file, DownloadSource};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tokio::io::AsyncReadExt;

const MAX_MANIFEST: usize = 32 * 1024;
const STAGE_EVENT: &str = "battleforge-stage-progress";
const PLANETKAI_MANIFEST: &str =
    "http://planetkai.hopto.org:7384/media/battleforge/0.1.22/battleforge-launcher.json";
const PLANETKAI_MANIFEST_SHA256: &str =
    "2c72b54a5c28f5731fb6e0cf048adeff39a71320648f5bbc2fd5382d9b919931";

/// Legacy transport is restricted to the known PlanetKai release directory.
/// The build must pin the entire manifest, and its hashes gate every byte of Setup.
pub(super) fn planetkai_release_url(url: &url::Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("planetkai.hopto.org")
        && url.port() == Some(7384)
        && url.path().starts_with("/media/battleforge/0.1.22/")
        && !url.path()["/media/battleforge/0.1.22/".len()..].contains('/')
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Release {
    version: String,
    files: Vec<Part>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Part {
    name: String,
    size: u64,
    sha256: String,
}

#[derive(Clone)]
enum Source {
    Local(PathBuf),
    Remote(url::Url),
}

impl Source {
    fn parse(value: &str, hash: &str) -> Result<Self, String> {
        let path = Path::new(value);
        if path.is_absolute() {
            return Ok(Self::Local(path.to_path_buf()));
        }
        let url =
            url::Url::parse(value).map_err(|_| "Use an absolute manifest path or HTTPS URL.")?;
        let pinned_legacy = url.as_str() == PLANETKAI_MANIFEST
            && hash.eq_ignore_ascii_case(PLANETKAI_MANIFEST_SHA256);
        if (!pinned_legacy && url.scheme() != "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("Battleforge needs a direct HTTPS manifest or the pinned 0.1.22 PlanetKai endpoint.".into());
        }
        Ok(Self::Remote(url))
    }

    async fn read(&self) -> Result<Vec<u8>, String> {
        let mut bytes = Vec::new();
        match self {
            Self::Local(path) => {
                tokio::fs::File::open(path)
                    .await
                    .map_err(|e| format!("Could not open manifest: {e}"))?
                    .take(MAX_MANIFEST as u64 + 1)
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            Self::Remote(url) => {
                let mut response = reqwest::Client::builder()
                    .https_only(!planetkai_release_url(url))
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(30))
                    .build()
                    .map_err(|e| e.to_string())?
                    .get(url.clone())
                    .send()
                    .await
                    .map_err(|e| format!("Could not fetch manifest: {e}"))?
                    .error_for_status()
                    .map_err(|e| e.to_string())?;
                while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
                    if chunk.len() > MAX_MANIFEST.saturating_sub(bytes.len()) {
                        return Err("Battleforge manifest is too large.".into());
                    }
                    bytes.extend_from_slice(&chunk);
                }
            }
        }
        if bytes.len() > MAX_MANIFEST {
            return Err("Battleforge manifest is too large.".into());
        }
        Ok(bytes)
    }

    fn part(&self, name: &str) -> Result<DownloadSource, String> {
        match self {
            Self::Local(path) => Ok(DownloadSource::Local(
                path.parent()
                    .ok_or("Manifest needs a parent directory.")?
                    .join(name),
            )),
            Self::Remote(url) => url
                .join(name)
                .map(DownloadSource::Remote)
                .map_err(|e| e.to_string()),
        }
    }
}

fn hash_syntax(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|ch| ch.is_ascii_hexdigit())
}

fn parse_release(bytes: &[u8], expected: &str) -> Result<Release, String> {
    if !hash_syntax(expected) || !hex::encode(Sha256::digest(bytes)).eq_ignore_ascii_case(expected)
    {
        return Err("Battleforge manifest does not match its pinned SHA-256.".into());
    }
    let release: Release =
        serde_json::from_slice(bytes).map_err(|e| format!("Invalid Battleforge manifest: {e}"))?;
    let version: Vec<_> = release.version.split('.').collect();
    if version.len() != 3
        || version
            .iter()
            .any(|v| v.is_empty() || v.len() > 5 || !v.bytes().all(|b| b.is_ascii_digit()))
        || !(2..=32).contains(&release.files.len())
    {
        return Err("Expected a version and a complete multipart Battleforge Setup.".into());
    }
    let stem = format!("Battleforge-{}-Offline-Installer", release.version);
    for (index, file) in release.files.iter().enumerate() {
        let expected_name = if index == 0 {
            format!("{stem}.exe")
        } else {
            format!("{stem}-{index}.bin")
        };
        if file.name != expected_name
            || file.size == 0
            || file.size > 8 * 1024 * 1024 * 1024
            || !hash_syntax(&file.sha256)
        {
            return Err(format!(
                "Invalid Battleforge installer part; expected {expected_name}."
            ));
        }
    }
    Ok(release)
}

async fn matches(path: &Path, part: &Part) -> Result<bool, String> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(m) if m.is_file() && m.len() == part.size => {
            Ok(sha256_file(path).await?.eq_ignore_ascii_case(&part.sha256))
        }
        Ok(m) if !m.is_file() => Err(format!("Expected a regular file at {}.", path.display())),
        Ok(_) => Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    phase: &'static str,
    name: String,
    done: u64,
    total: u64,
}

async fn stage<F>(
    source: &Source,
    release: &Release,
    folder: &Path,
    mut progress: F,
) -> Result<(), String>
where
    F: FnMut(Progress),
{
    tokio::fs::create_dir_all(folder)
        .await
        .map_err(|e| e.to_string())?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(folder.join(".stage.lock"))
        .map_err(|e| e.to_string())?;
    fs2::FileExt::try_lock_exclusive(&lock)
        .map_err(|e| format!("Could not lock the Battleforge download folder: {e}"))?;
    let total = release.files.iter().map(|p| p.size).sum();
    let mut done = 0;
    let mut last_tick = Instant::now();
    // The Setup executable is verified/staged last. A fresh interrupted download
    // therefore cannot expose a half-staged installer in the folder.
    for part in release.files.iter().skip(1).chain(release.files.first()) {
        let final_path = folder.join(&part.name);
        progress(Progress {
            phase: "checking",
            name: part.name.clone(),
            done,
            total,
        });
        if !matches(&final_path, part).await? {
            let partial = folder.join(format!("{}.part", part.name));
            let prior = match tokio::fs::symlink_metadata(&partial).await {
                Ok(m) if m.is_file() => m.len(),
                Ok(_) => return Err("Download temporary path is not a regular file.".into()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
                Err(e) => return Err(e.to_string()),
            };
            // Allow for servers which ignore Range and restart the file; overwriting
            // a partial releases its existing space, so only the remainder is new.
            let needed = part.size.saturating_sub(prior);
            if fs2::available_space(folder).map_err(|e| e.to_string())? < needed {
                return Err(format!("Not enough disk space to download {}.", part.name));
            }
            copy_or_download(
                source.part(&part.name)?,
                &partial,
                Some(part.size),
                |current| {
                    if last_tick.elapsed() >= Duration::from_millis(150) {
                        progress(Progress {
                            phase: "downloading",
                            name: part.name.clone(),
                            done: done + current.min(part.size),
                            total,
                        });
                        last_tick = Instant::now();
                    }
                },
                true,
            )
            .await?;
            progress(Progress {
                phase: "checking",
                name: part.name.clone(),
                done,
                total,
            });
            if !matches(&partial, part).await? {
                tokio::fs::remove_file(&partial)
                    .await
                    .map_err(|e| e.to_string())?;
                return Err(format!(
                    "Downloaded {} failed verification. Retry to fetch it again.",
                    part.name
                ));
            }
            tokio::fs::rename(&partial, &final_path)
                .await
                .map_err(|e| format!("Could not stage {}: {e}", part.name))?;
        }
        done += part.size;
    }
    Ok(())
}

fn manifest_config() -> Result<Option<(Source, String)>, String> {
    let (source, hash, compiled) = match (
        option_env!("BATTLEFORGE_RELEASE_MANIFEST_URL"),
        option_env!("BATTLEFORGE_RELEASE_MANIFEST_SHA256"),
    ) {
        (Some(s), Some(h)) => (s.to_owned(), h.to_owned(), true),
        (None, None) if cfg!(feature = "battleforge-player") => (
            PLANETKAI_MANIFEST.to_owned(),
            PLANETKAI_MANIFEST_SHA256.to_owned(),
            true,
        ),
        (None, None) if cfg!(debug_assertions) => {
            let Ok(s) = std::env::var("ESTERIA_BATTLEFORGE_MANIFEST") else {
                return Ok(None);
            };
            let h = std::env::var("ESTERIA_BATTLEFORGE_MANIFEST_SHA256")
                .map_err(|_| "Battleforge manifest checksum is not configured.")?;
            (s, h, false)
        }
        (None, None) => return Ok(None),
        _ => {
            return Err("Battleforge release URL and checksum must be configured together.".into())
        }
    };
    if !hash_syntax(&hash) {
        return Err("Battleforge manifest checksum must be a SHA-256.".into());
    }
    let source = Source::parse(&source, &hash)?;
    if compiled && !matches!(source, Source::Remote(_)) {
        return Err("A player build must use the remote Battleforge feed.".into());
    }
    Ok(Some((source, hash.to_ascii_lowercase())))
}

#[derive(Serialize)]
pub(super) struct Offer {
    version: String,
    bytes: u64,
}

#[tauri::command]
pub(super) async fn battleforge_offer() -> Result<Option<Offer>, String> {
    if !cfg!(windows) {
        return Ok(None);
    }
    let Some((source, hash)) = manifest_config()? else {
        return Ok(None);
    };
    let release = parse_release(&source.read().await?, &hash)?;
    Ok(Some(Offer {
        bytes: release.files.iter().map(|p| p.size).sum(),
        version: release.version,
    }))
}

fn storage(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("Battleforge"))
}

fn operation_lock(root: &Path) -> Result<std::fs::File, String> {
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(".operation.lock"))
        .map_err(|e| e.to_string())?;
    fs2::FileExt::try_lock_exclusive(&lock).map_err(|e| {
        format!("Another Battleforge operation is running, or the install folder is locked: {e}")
    })?;
    Ok(lock)
}

fn installed_version(folder: &Path) -> Option<String> {
    if !folder.is_absolute() || !folder.join("battleforge-app.exe").is_file() {
        return None;
    }
    let marker = std::fs::read_to_string(folder.join("battleforge-bundled-assets.ini")).ok()?;
    if marker.lines().any(|l| l.trim() == "LocalPreview=1") {
        return None;
    }
    let version = marker
        .lines()
        .find_map(|l| l.trim().strip_prefix("Version="))?;
    let parts: Vec<_> = version.split('.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|p| p.is_empty() || p.len() > 5 || !p.bytes().all(|ch| ch.is_ascii_digit()))
    {
        return None;
    }
    let packs = folder.join("AssetPacks").join(version);
    for mode in ["Classic", "Esteria"] {
        let data = packs.join(mode).join("Data");
        if [
            "common.MPQ",
            "lichking.MPQ",
            "enUS/locale-enUS.MPQ",
            "enUS/speech-enUS.MPQ",
        ]
        .iter()
        .any(|file| !data.join(file).is_file())
        {
            return None;
        }
    }
    if !packs
        .join("Esteria/Data/battleforge-esteria-hd.archives")
        .is_file()
    {
        return None;
    }
    Some(version.to_owned())
}

#[cfg(windows)]
fn registered_installs() -> Result<Vec<PathBuf>, String> {
    use winreg::{enums::*, RegKey};
    const KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{8F3C2B1E-6D4A-4E7B-9C1F-BF0A1B2C3D4E}_is1";
    let mut paths = Vec::new();
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let owner = RegKey::predef(hive);
        for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let key = match owner.open_subkey_with_flags(KEY, KEY_READ | view) {
                Ok(key) => key,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    return Err(format!(
                        "Could not check for an existing Battleforge install: {e}"
                    ))
                }
            };
            let path: std::ffi::OsString = key.get_value("InstallLocation")
                .map_err(|_| "An existing Battleforge install is registered without a path. Repair it with Windows Setup first.")?;
            let path = PathBuf::from(path);
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    Ok(paths)
}

#[cfg(not(windows))]
fn registered_installs() -> Result<Vec<PathBuf>, String> {
    Ok(Vec::new())
}

fn find_installed(root: &Path) -> Result<Option<(PathBuf, String)>, String> {
    let default = root.join("Game");
    for folder in std::iter::once(default).chain(registered_installs()?) {
        if let Some(version) = installed_version(&folder) {
            return Ok(Some((folder, version)));
        }
    }
    Ok(None)
}

#[tauri::command]
pub(super) fn battleforge_installed(app: tauri::AppHandle) -> Result<Option<String>, String> {
    Ok(find_installed(&storage(&app)?)?.map(|(_, version)| version))
}

#[tauri::command]
pub(super) async fn install_battleforge(app: tauri::AppHandle) -> Result<String, String> {
    if !cfg!(windows) {
        return Err("Battleforge Setup is available on Windows only.".into());
    }
    let root = storage(&app)?;
    let _lock = operation_lock(&root)?;
    if let Some((_, version)) = find_installed(&root)? {
        return Ok(version);
    }
    let target = root.join("Game");
    if registered_installs()?.iter().any(|path| {
        match (path.canonicalize(), target.canonicalize()) {
            (Ok(a), Ok(b)) => a != b,
            _ => true,
        }
    }) {
        return Err("An existing Battleforge installation needs repair. Run its installer before using Play here.".into());
    }
    let ticket = root.join(".managed-install");
    if target.exists() && !ticket.is_file() {
        return Err("The Launcher game folder already exists but is not Launcher-managed. Move it before installing.".into());
    }
    if target.exists() {
        let actual = target.canonicalize().map_err(|e| e.to_string())?;
        let parent = root.canonicalize().map_err(|e| e.to_string())?;
        if actual != parent.join("Game") {
            return Err("The Launcher game folder is redirected. Setup was not started.".into());
        }
    }
    let (source, hash) = manifest_config()?.ok_or("Battleforge delivery is not configured.")?;
    let release = parse_release(&source.read().await?, &hash)?;
    let folder = root
        .join("Setup")
        .join(format!("{}-{hash}", release.version));
    let post = |event| {
        let _ = app.emit(STAGE_EVENT, event);
    };
    stage(&source, &release, &folder, post).await?;
    if !ticket.exists() {
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&ticket)
            .map_err(|e| format!("Could not reserve the install folder: {e}"))?;
    }
    post(Progress {
        phase: "installing",
        name: String::new(),
        done: 0,
        total: 0,
    });
    let setup = folder.join(&release.files[0].name);
    let destination = target.clone();
    let exit = tauri::async_runtime::spawn_blocking(move || {
        setup_command(&setup, &folder, &destination).status()
    })
    .await
    .map_err(|e| format!("Battleforge Setup did not finish: {e}"))?
    .map_err(|e| format!("Could not start Battleforge Setup: {e}"))?;
    if !exit.success() {
        return Err(format!(
            "Battleforge Setup did not complete ({exit}). Retry Install to reuse verified files."
        ));
    }
    installed_version(&target).filter(|v| v == &release.version).ok_or_else(|| {
        "Setup exited, but the expected version or one of its bundled asset packs was not found.".into()
    })
}

#[tauri::command]
pub(super) fn play_battleforge(app: tauri::AppHandle) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("Battleforge is available on Windows only.".into());
    }
    let root = storage(&app)?;
    let _lock = operation_lock(&root)?;
    let (folder, _) = find_installed(&root)?.ok_or("Install Battleforge before playing.")?;
    game_command(&folder)
        .spawn()
        .map_err(|e| format!("Could not start Battleforge: {e}"))?;
    Ok(())
}

fn setup_command(setup: &Path, folder: &Path, destination: &Path) -> std::process::Command {
    let mut dir = std::ffi::OsString::from("/DIR=");
    dir.push(destination);
    let mut command = std::process::Command::new(setup);
    command
        .current_dir(folder)
        .args([
            "/SP-",
            "/SILENT",
            "/SUPPRESSMSGBOXES",
            "/NORESTART",
            "/CURRENTUSER",
            "/NOCLOSEAPPLICATIONS",
            "/MERGETASKS=!desktopicon",
        ])
        .arg(dir);
    command
}

fn game_command(folder: &Path) -> std::process::Command {
    let mut command = std::process::Command::new(folder.join("battleforge-app.exe"));
    command.current_dir(folder);
    command
}

#[cfg(test)]
mod tests {
    use super::*;

    const STEM: &str = "Battleforge-0.1.22-Offline-Installer";

    fn fixture() -> serde_json::Value {
        let part = |extension: &str, data: &[u8]| {
            serde_json::json!({
                "name": format!("{STEM}{extension}"),
                "size": data.len(),
                "sha256": hex::encode(Sha256::digest(data)),
            })
        };
        serde_json::json!({
            "version": "0.1.22",
            "files": [part(".exe", b"setup"), part("-1.bin", b"art assets")],
        })
    }

    fn decode(fixture: &serde_json::Value) -> Result<Release, String> {
        let bytes = serde_json::to_vec(fixture).unwrap();
        parse_release(&bytes, &hex::encode(Sha256::digest(&bytes)))
    }

    #[test]
    fn plaintext_is_restricted_to_the_exact_planetkai_release_and_digest() {
        assert!(Source::parse(PLANETKAI_MANIFEST, PLANETKAI_MANIFEST_SHA256).is_ok());
        assert!(Source::parse(PLANETKAI_MANIFEST, &"0".repeat(64)).is_err());
        for invalid in [
            "http://other.example:7384/media/battleforge/0.1.22/battleforge-launcher.json",
            "http://planetkai.hopto.org:7384/media/battleforge/0.1.23/battleforge-launcher.json",
            "http://planetkai.hopto.org:7384/media/battleforge/0.1.22/battleforge-launcher.json?x=1",
            "http://planetkai.hopto.org:7384/media/battleforge/0.1.22//battleforge-launcher.json",
        ] {
            assert!(Source::parse(invalid, PLANETKAI_MANIFEST_SHA256).is_err(), "{invalid}");
        }
    }

    #[tokio::test]
    #[ignore = "requires live access to the PlanetKai release CDN; downloads only the Setup EXE"]
    async fn planetkai_validates_feed_and_resumes_the_actual_setup_file() {
        let (source, pin) = manifest_config()
            .unwrap()
            .expect("build with battleforge-player");
        let release = parse_release(&source.read().await.unwrap(), &pin).unwrap();
        assert_eq!(release.version, "0.1.22");
        assert_eq!(release.files.len(), 9);
        let part = &release.files[0];
        let DownloadSource::Remote(url) = source.part(&part.name).unwrap() else {
            panic!("expected the remote feed");
        };
        let first = reqwest::Client::new()
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-127")
            .send()
            .await
            .unwrap();
        assert_eq!(first.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        let prefix = first.bytes().await.unwrap();
        assert_eq!(prefix.len(), 128);
        let dir = tempfile::tempdir().unwrap();
        let partial = dir.path().join("setup.part");
        std::fs::write(&partial, prefix).unwrap();
        let mut start = None;
        copy_or_download(
            source.part(&part.name).unwrap(),
            &partial,
            Some(part.size),
            |bytes| {
                start.get_or_insert(bytes);
            },
            true,
        )
        .await
        .unwrap();
        assert_eq!(start, Some(128));
        assert!(matches(&partial, part).await.unwrap());
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires Inno Setup 6; installs a synthetic multipart fixture into a temp dir"]
    async fn windows_setup_handoff_installs_staged_fixture_without_touching_existing_game() {
        let root = tempfile::tempdir().unwrap();
        let content = root.path().join("content");
        std::fs::create_dir(&content).unwrap();
        std::fs::write(content.join("battleforge-app.exe"), b"fixture").unwrap();
        std::fs::write(
            content.join("battleforge-bundled-assets.ini"),
            "[AssetPacks]\nVersion=0.1.22\n",
        )
        .unwrap();
        for mode in ["Classic", "Esteria"] {
            let data = content.join("AssetPacks/0.1.22").join(mode).join("Data");
            std::fs::create_dir_all(data.join("enUS")).unwrap();
            for file in [
                "common.MPQ",
                "lichking.MPQ",
                "enUS/locale-enUS.MPQ",
                "enUS/speech-enUS.MPQ",
            ] {
                std::fs::write(data.join(file), b"fixture").unwrap();
            }
        }
        std::fs::write(
            content.join("AssetPacks/0.1.22/Esteria/Data/battleforge-esteria-hd.archives"),
            b"fixture",
        )
        .unwrap();
        let script = root.path().join("fixture.iss");
        let text = r#"[Setup]
AppId=BattleforgeLauncherSmokeFixture
AppName=Battleforge Launcher Fixture
AppVersion=0.1.22
DefaultDirName={localappdata}\BattleforgeLauncherSmokeFixture
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
Uninstallable=no
CreateUninstallRegKey=no
DisableProgramGroupPage=yes
DiskSpanning=yes
DiskSliceSize=5000000
Compression=none
OutputDir=media
OutputBaseFilename=Battleforge-0.1.22-Offline-Installer
[Files]
Source: "content\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs
"#;
        std::fs::write(&script, text).unwrap();
        let compiler = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap())
            .join("Programs/Inno Setup 6/ISCC.exe");
        let build = std::process::Command::new(compiler)
            .arg(&script)
            .output()
            .unwrap();
        assert!(
            build.status.success(),
            "{} {}",
            String::from_utf8_lossy(&build.stdout),
            String::from_utf8_lossy(&build.stderr)
        );
        let input = root.path().join("media");
        let files: Vec<_> = [format!("{STEM}.exe"), format!("{STEM}-1.bin")]
            .into_iter()
            .map(|name| {
                let path = input.join(&name);
                let bytes = std::fs::read(path).unwrap();
                serde_json::json!({ "name": name, "size": bytes.len(), "sha256": hex::encode(Sha256::digest(&bytes)) })
            }).collect();
        let release = decode(&serde_json::json!({ "version": "0.1.22", "files": files })).unwrap();
        let source = Source::Local(input.join("battleforge-launcher.json"));
        let staged = root.path().join("download");
        stage(&source, &release, &staged, |_| {}).await.unwrap();
        let install = root.path().join("Managed Battleforge With Spaces");
        assert!(installed_version(&install).is_none());
        let exit = setup_command(&staged.join(&release.files[0].name), &staged, &install)
            .output()
            .unwrap();
        assert!(
            exit.status.success(),
            "setup status {:?}: {}",
            exit.status,
            String::from_utf8_lossy(&exit.stderr)
        );
        assert_eq!(installed_version(&install).as_deref(), Some("0.1.22"));
    }

    #[test]
    fn checks_pin_and_rejects_wrong_or_noncontiguous_media_names() {
        assert!(decode(&fixture()).is_ok());
        let raw = serde_json::to_vec(&fixture()).unwrap();
        assert!(parse_release(&raw, &"0".repeat(64)).is_err());
        let mut invalid = fixture();
        invalid["files"][1]["name"] = serde_json::json!(format!("{STEM}-2.bin"));
        assert!(decode(&invalid).is_err());
        invalid["files"][1]["name"] = serde_json::json!("../elsewhere.bin");
        assert!(decode(&invalid).is_err());
        invalid = fixture();
        invalid["files"].as_array_mut().unwrap().pop();
        assert!(decode(&invalid).is_err());
    }

    #[test]
    fn recognizes_only_a_complete_nonpreview_bundle() {
        let fixture = tempfile::tempdir().unwrap();
        let folder = fixture.path();
        let marker = folder.join("battleforge-bundled-assets.ini");
        std::fs::write(&marker, "[AssetPacks]\nVersion=0.1.22\n").unwrap();
        std::fs::write(folder.join("battleforge-app.exe"), b"fixture").unwrap();
        assert_eq!(installed_version(folder), None);
        for mode in ["Classic", "Esteria"] {
            let data = folder.join("AssetPacks/0.1.22").join(mode).join("Data");
            std::fs::create_dir_all(data.join("enUS")).unwrap();
            for file in [
                "common.MPQ",
                "lichking.MPQ",
                "enUS/locale-enUS.MPQ",
                "enUS/speech-enUS.MPQ",
            ] {
                std::fs::write(data.join(file), b"fixture").unwrap();
            }
        }
        let hd = folder.join("AssetPacks/0.1.22/Esteria/Data/battleforge-esteria-hd.archives");
        std::fs::write(&hd, b"fixture").unwrap();
        assert_eq!(installed_version(folder).as_deref(), Some("0.1.22"));
        std::fs::write(&marker, "[AssetPacks]\nVersion=0.1.22\nLocalPreview=1\n").unwrap();
        assert!(installed_version(folder).is_none());
        std::fs::write(&marker, "Version=../0.1.22\n").unwrap();
        assert!(installed_version(folder).is_none());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires the verified standalone 0.1.22 release installed on this Windows account"]
    fn probes_registered_release_without_opening_the_game_window() {
        let isolated = tempfile::tempdir().unwrap();
        let (folder, version) = find_installed(isolated.path())
            .unwrap()
            .expect("registered Battleforge");
        assert_eq!(version, "0.1.22");
        for (mode, label) in [("classic", "Classic"), ("esteria", "Esteria")] {
            std::fs::write(
                isolated.path().join("settings.ini"),
                format!("asset_mode={mode}\n"),
            )
            .unwrap();
            let output = game_command(&folder)
                .env("BATTLEFORGE_ASSET_PROBE", "1")
                .env("BATTLEFORGE_CONFIG_DIR", isolated.path())
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                stdout.contains(&format!("Battleforge asset probe PASS: {label};")),
                "{stdout}"
            );
        }
    }

    #[test]
    fn concurrent_operations_cannot_share_the_install_folder() {
        let fixture = tempfile::tempdir().unwrap();
        let first = operation_lock(fixture.path()).unwrap();
        assert!(operation_lock(fixture.path()).is_err());
        drop(first);
        assert!(operation_lock(fixture.path()).is_ok());
    }

    #[tokio::test]
    async fn verifies_all_parts_retries_corruption_and_reuses_a_good_part() {
        let input = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let manifest = decode(&fixture()).unwrap();
        let setup = &manifest.files[0].name;
        let bin = &manifest.files[1].name;
        let source = Source::Local(input.path().join("battleforge.json"));
        std::fs::write(input.path().join(setup), b"setup").unwrap();
        std::fs::write(input.path().join(bin), b"BAD ASSETS").unwrap();
        assert!(stage(&source, &manifest, output.path(), |_| {})
            .await
            .is_err());
        assert!(!output.path().join(setup).exists());
        assert!(!output.path().join(format!("{bin}.part")).exists());

        std::fs::write(input.path().join(bin), b"art assets").unwrap();
        stage(&source, &manifest, output.path(), |_| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(output.path().join(setup)).unwrap(), b"setup");

        std::fs::write(output.path().join(setup), b"wrong").unwrap();
        std::fs::remove_file(input.path().join(bin)).unwrap();
        stage(&source, &manifest, output.path(), |_| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(output.path().join(setup)).unwrap(), b"setup");
        assert_eq!(
            std::fs::read(output.path().join(bin)).unwrap(),
            b"art assets"
        );
    }
}
