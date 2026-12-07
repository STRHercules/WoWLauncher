//! Admin-selected first-install archives. Updates remain governed by the file manifest.
use super::*;

pub(crate) static INSTALL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Bootstrap {
    version: String,
    #[serde(default = "parallelism")]
    parallel_downloads: usize,
    archives: Vec<Archive>,
}

fn parallelism() -> usize {
    4
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Archive {
    entry: String,
    parts: Vec<Part>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Part {
    name: String,
    url: String,
    size: u64,
    sha256: String,
}

fn safe_name(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.contains(['/', '\\', ':'])
        || value.ends_with(['.', ' '])
        || value.chars().any(|c| c.is_control())
    {
        return Err(format!("Unsafe archive part name: {value}"));
    }
    Ok(())
}

impl Bootstrap {
    fn validate(&self) -> Result<u64, String> {
        if self.version.is_empty() || self.archives.is_empty() || self.archives.len() > 256 {
            return Err("Initial download has no valid archive set.".into());
        }
        let mut total = 0u64;
        for archive in &self.archives {
            safe_name(&archive.entry)?;
            let entry = archive.entry.to_ascii_lowercase();
            if !(entry.ends_with(".7z")
                || entry.ends_with(".zip")
                || entry.ends_with(".7z.001")
                || entry.ends_with(".zip.001"))
            {
                return Err(format!("Unsupported archive entry: {}", archive.entry));
            }
            if archive.parts.is_empty()
                || archive.parts.len() > 4096
                || !archive.parts.iter().any(|p| p.name == archive.entry)
            {
                return Err("Archive entry must be included in its parts.".into());
            }
            let mut names = HashSet::new();
            for part in &archive.parts {
                safe_name(&part.name)?;
                if !names.insert(part.name.to_ascii_lowercase())
                    || part.size == 0
                    || part.sha256.len() != 64
                    || !part.sha256.chars().all(|c| c.is_ascii_hexdigit())
                {
                    return Err(format!("Invalid initial download part: {}", part.name));
                }
                total = total
                    .checked_add(part.size)
                    .ok_or("Archive size overflow")?;
            }
        }
        Ok(total)
    }
}

/// Any existing payload goes through hash repair, even when Wow.exe is missing.
pub(crate) fn has_client_files(root: &Path) -> Result<bool, String> {
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        if !entry
            .map_err(|e| e.to_string())?
            .file_name()
            .eq_ignore_ascii_case(".launcher")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn extractor(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        let bundled = app
            .path()
            .resource_dir()
            .map_err(|e| e.to_string())?
            .join("resources/7zip/7z.exe");
        if bundled.is_file() {
            return Ok(bundled);
        }
        let development = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/7zip/7z.exe");
        if cfg!(debug_assertions) && development.is_file() {
            return Ok(development);
        }
        Err("The launcher is missing its bundled 7-Zip extractor. Reinstall the launcher.".into())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        for command in ["7zz", "7z"] {
            if Command::new(command)
                .arg("i")
                .output()
                .is_ok_and(|o| o.status.success())
            {
                return Ok(command.into());
            }
        }
        Err("Install 7-Zip (7zz or 7z) to extract initial client archives.".into())
    }
}

fn seven_zip(tool: &Path) -> Command {
    let mut cmd = Command::new(tool);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn validate_listing(listing: &str) -> Result<u64, String> {
    let mut paths = 0;
    let mut expanded = 0u64;
    for line in listing.lines() {
        if !line.is_empty() && !line.contains(" = ") {
            return Err("Archive contains an unsupported filename or listing record.".into());
        }
        if line == "Encrypted = +" {
            return Err("Encrypted initial archives are not supported.".into());
        }
        if let Some(size) = line.strip_prefix("Size = ") {
            expanded = expanded
                .checked_add(size.parse::<u64>().map_err(|_| "Invalid archive size")?)
                .ok_or("Expanded archive size overflow")?;
        }
        if let Some(name) = line.strip_prefix("Path = ") {
            paths += 1;
            let normalized = name.replace('\\', "/");
            if normalized.split('/').any(|p| {
                p == ".."
                    || p.eq_ignore_ascii_case(".launcher")
                    || p.contains(':')
                    || p.ends_with(['.', ' '])
            }) || normalized.starts_with('/')
            {
                return Err(format!("Archive contains an unsafe path: {name}"));
            }
            validate_relative_path(&normalized)?;
        }
        if line.starts_with("Symbolic Link = ")
            || line.starts_with("Hard Link = ")
            || (line.starts_with("Attributes = ")
                && (line.contains("l") || line.contains("Reparse")))
        {
            return Err("Archive links are not allowed.".into());
        }
    }
    if paths == 0 {
        return Err("Archive contains no files.".into());
    }
    Ok(expanded)
}

fn extract(tool: &Path, entry: &Path, target: &Path) -> Result<(), String> {
    let output = seven_zip(tool)
        .args(["l", "-slt", "-ba", "-sccUTF-8", "-p-", "--"])
        .arg(entry)
        .output()
        .map_err(|e| format!("Could not inspect archive: {e}"))?;
    if !output.status.success() {
        return Err(
            "Could not read archive. Check all volumes are present and unencrypted.".into(),
        );
    }
    let expanded = validate_listing(&String::from_utf8_lossy(&output.stdout))?;
    fs::create_dir_all(target).map_err(|e| e.to_string())?;
    if fs2::available_space(target).map_err(|e| e.to_string())? < expanded {
        return Err(format!(
            "Not enough disk space to extract {} (requires {} GiB).",
            entry.display(),
            expanded / (1024 * 1024 * 1024)
        ));
    }
    let status = seven_zip(tool)
        .args(["x", "-y", "-aoa", "-p-", "-bso0", "-bsp0"])
        .arg(format!("-o{}", target.display()))
        .arg("--")
        .arg(entry)
        .status()
        .map_err(|e| format!("Could not extract archive: {e}"))?;
    if !status.success() {
        return Err(
            "Client archive extraction failed. Check disk space and archive volumes.".into(),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn install_bootstrap(
    app: tauri::AppHandle,
    settings: LauncherSettings,
) -> Result<bool, String> {
    let _operation = INSTALL_LOCK
        .try_lock()
        .map_err(|_| "Another install operation is running.".to_string())?;
    let root = game_root_from_settings(&settings, true)?;
    if has_client_files(&root)? || settings.manifest_source.is_empty() {
        return Ok(false);
    }
    let (manifest, origin) = load_manifest(&settings.manifest_source).await?;
    let Some(config) = manifest.bootstrap else {
        return Ok(false);
    };
    let total = config.validate()?;
    let tool = extractor(&app)?;
    extras::PAUSED.store(false, Ordering::SeqCst);
    let identity = hex::encode(Sha256::digest(
        serde_json::to_vec(&config).map_err(|e| e.to_string())?,
    ));
    let work = root.join(".launcher/bootstrap").join(identity);
    fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let mut remaining = total;
    for (index, archive) in config.archives.iter().enumerate() {
        for part in &archive.parts {
            let existing = fs::metadata(work.join(index.to_string()).join(&part.name))
                .map(|m| m.len())
                .unwrap_or(0);
            remaining = remaining.saturating_sub(existing.min(part.size));
        }
    }
    if fs2::available_space(&root).map_err(|e| e.to_string())? < remaining {
        return Err("Not enough free space for the initial archives. Extraction also requires space for the expanded client.".into());
    }
    let started = Instant::now();
    let counters = Arc::new(Mutex::new(HashMap::<String, u64>::new()));
    let mut jobs = Vec::new();
    for (index, archive) in config.archives.iter().enumerate() {
        for part in &archive.parts {
            jobs.push((index, part.clone()));
        }
    }
    let count = jobs.len();
    let downloads = futures_util::stream::iter(jobs.into_iter().map(|(index, part)| {
        let app = &app;
        let origin = &origin;
        let work = &work;
        let counters = &counters;
        async move {
            let destination = work.join(index.to_string()).join(&part.name);
            let source = resolve_download_source(None, origin, Some(&part.url), &part.name)?;
            let key = format!("{index}/{}", part.name);
            copy_or_download_resumable(source, &destination, Some(part.size), |bytes| {
                let mut counts = counters.lock().unwrap();
                counts.insert(key.clone(), bytes);
                emit_patch_progress(
                    app,
                    "downloading-bundle",
                    &part.name,
                    0,
                    count,
                    counts.values().sum(),
                    total,
                    started,
                );
            })
            .await?;
            if fs::metadata(&destination).map_err(|e| e.to_string())?.len() != part.size
                || !sha256_file(&destination)
                    .await?
                    .eq_ignore_ascii_case(&part.sha256)
            {
                let _ = fs::remove_file(&destination);
                return Err(format!(
                    "Initial archive failed verification: {}. Retry to download this part again.",
                    part.name
                ));
            }
            Ok::<(), String>(())
        }
    }))
    .buffer_unordered(config.parallel_downloads.clamp(1, 8));
    futures_util::pin_mut!(downloads);
    while let Some(result) = downloads.next().await {
        result?;
    }
    if extras::PAUSED.load(Ordering::SeqCst) {
        return Err(extras::PAUSED_MESSAGE.into());
    }
    let stage = work.join("extracted");
    // Retry extraction into an empty tree; downloads remain resumable after a failed extraction.
    if stage.exists() {
        fs::remove_dir_all(&stage).map_err(|e| e.to_string())?;
    }
    for (index, archive) in config.archives.iter().enumerate() {
        emit_patch_progress(
            &app,
            "installing-bundle",
            &archive.entry,
            index,
            config.archives.len(),
            0,
            0,
            started,
        );
        let (tool, entry, stage) = (
            tool.clone(),
            work.join(index.to_string()).join(&archive.entry),
            stage.clone(),
        );
        tokio::task::spawn_blocking(move || extract(&tool, &entry, &stage))
            .await
            .map_err(|e| e.to_string())??;
        if extras::PAUSED.load(Ordering::SeqCst) {
            return Err(extras::PAUSED_MESSAGE.into());
        }
    }
    let source = if stage.join("Wow.exe").is_file() {
        stage.clone()
    } else {
        let candidates: Vec<_> = fs::read_dir(&stage)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.join("Wow.exe").is_file())
            .collect();
        if candidates.len() != 1 {
            return Err(
                "Archives must contain one client with Wow.exe at the root or inside one folder."
                    .into(),
            );
        }
        candidates[0].clone()
    };
    let target = root.clone();
    tokio::task::spawn_blocking(move || extras::move_tree(&source, &target))
        .await
        .map_err(|e| e.to_string())??;
    let _ = fs::remove_dir_all(&work);
    Ok(true)
}

fn validate_wipe(root: &Path, executable: &Path) -> Result<(), String> {
    if !root.is_absolute()
        || root.parent().is_none()
        || executable.starts_with(root)
        || !(root.join("Wow.exe").is_file()
            || root.join("Data").is_dir()
            || root.join(".launcher/bootstrap").is_dir())
    {
        return Err(
            "Fresh install requires a dedicated client folder, separate from the launcher.".into(),
        );
    }
    for key in [
        "USERPROFILE",
        "HOME",
        "SystemRoot",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "APPDATA",
        "LOCALAPPDATA",
    ] {
        if let Some(value) = env::var_os(key) {
            if let Ok(protected) = fs::canonicalize(value) {
                if root == protected
                    || protected.starts_with(root)
                    || (key == "SystemRoot" && root.starts_with(protected))
                {
                    return Err("Cannot wipe a system or profile folder.".into());
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn wipe_installation(
    settings: LauncherSettings,
    confirmation: String,
) -> Result<(), String> {
    let _operation = INSTALL_LOCK
        .try_lock()
        .map_err(|_| "Another install operation is running.".to_string())?;
    if is_game_running() {
        return Err("Close the game before starting over.".into());
    }
    if confirmation != settings.game_path
        || settings.game_path != load_settings_from_disk().game_path
    {
        return Err("Confirm the saved installation path before wiping.".into());
    }
    let selected = game_root_from_settings(&settings, false)?;
    if fs::symlink_metadata(&selected)
        .map_err(|e| e.to_string())?
        .file_type()
        .is_symlink()
    {
        return Err("Cannot wipe a linked installation folder.".into());
    }
    let root = fs::canonicalize(&selected).map_err(|e| e.to_string())?;
    let executable = fs::canonicalize(env::current_exe().map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    validate_wipe(&root, &executable)?;
    let mut cache = load_hash_cache();
    let prefix = format!("{}|", selected.to_string_lossy().to_lowercase());
    cache.retain(|key, _| !key.starts_with(&prefix));
    save_hash_cache(&cache)?;
    tokio::task::spawn_blocking(move || {
        // Delete only the verified selected folder, keeping the folder itself as the install target.
        for entry in fs::read_dir(&root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let target = entry.path();
            if target.parent() != Some(root.as_path()) {
                return Err("Invalid wipe target.".into());
            }
            let metadata = fs::symlink_metadata(&target).map_err(|e| e.to_string())?;
            if metadata.is_dir() && !metadata.file_type().is_symlink() {
                fs::remove_dir_all(&target)
            } else {
                fs::remove_file(&target)
            }
            .map_err(|e| format!("Could not remove {}: {e}", target.display()))?;
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_archive_traversal_links_and_reserved_paths() {
        for listing in [
            "Path = ../Wow.exe",
            "Path = C:\\evil",
            "Path = .launcher/state",
            "Path = /evil",
            "Path = foo\nSymbolic Link = ../bar",
            "Path = file:stream",
        ] {
            assert!(validate_listing(listing).is_err(), "{listing}");
        }
        assert!(validate_listing("Path = Client/Data/common.MPQ\nSize = 10").is_ok());
    }
    #[test]
    fn partial_clients_use_hash_repair() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join(".launcher")).unwrap();
        assert!(!has_client_files(temp.path()).unwrap());
        fs::create_dir(temp.path().join("Data")).unwrap();
        assert!(has_client_files(temp.path()).unwrap());
        assert!(validate_wipe(temp.path(), &temp.path().join("launcher.exe")).is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn extracts_independent_and_numbered_zip_and_7z_archives() {
        let tool = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/7zip/7z.exe");
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("payload");
        fs::create_dir_all(source.join("Data")).unwrap();
        fs::write(source.join("Wow.exe"), b"test-client").unwrap();
        let payload: Vec<u8> = (0..10000)
            .map(|i| ((i * 73 + i / 19) % 256) as u8)
            .collect();
        fs::write(source.join("Data/common.MPQ"), &payload).unwrap();
        for kind in ["zip", "7z"] {
            for split in [false, true] {
                let name = format!("client-{}.{kind}", if split { "split" } else { "full" });
                let archive = temp.path().join(&name);
                let mut command = seven_zip(&tool);
                command
                    .current_dir(&source)
                    .args(["a", "-mx=0", "-bso0", "-bsp0"]);
                if split {
                    command.arg("-v1k");
                }
                assert!(command.arg(&archive).arg(".").status().unwrap().success());
                let entry = if split {
                    temp.path().join(format!("{name}.001"))
                } else {
                    archive
                };
                let target = temp.path().join(format!("out-{kind}-{split}"));
                extract(&tool, &entry, &target).unwrap();
                assert_eq!(fs::read(target.join("Data/common.MPQ")).unwrap(), payload);
                assert_eq!(fs::read(target.join("Wow.exe")).unwrap(), b"test-client");
            }
        }
    }
}
