//! Verified Over-The-Air (OTA) web bundle manager (`dist/` zip verification, atomic staging,
//! rollback-on-failed-boot, and C ABI hooks for `ios-native/OpenNoteShell.m`).

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::{CStr, CString};
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::raw::c_char;
use std::path::{Path, PathBuf};

/// Maximum total uncompressed size accepted for an OTA web bundle (128 MiB).
const MAX_EXTRACT_BYTES: u64 = 128 << 20;
const MANIFEST_NAME: &str = "ota-manifest.json";
const BOOTING_SENTINEL: &str = "booting";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OtaManifest {
    pub version: String,
    pub min_native: String,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BootDecision {
    pub root: Option<PathBuf>,
    pub ota_version: Option<String>,
    pub rolled_back: bool,
}

/// Compares dotted numeric semvers (`"v3.1.0"` vs `"3.1.0"`). Returns -1, 0, or 1.
pub fn compare_versions(a: &str, b: &str) -> i32 {
    let parse = |s: &str| -> Vec<u64> {
        s.trim()
            .trim_start_matches(['v', 'V'])
            .split(['.', '-'])
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let x = parse(a);
    let y = parse(b);
    for i in 0..x.len().max(y.len()) {
        let vx = *x.get(i).unwrap_or(&0);
        let vy = *y.get(i).unwrap_or(&0);
        if vx != vy {
            return if vx > vy { 1 } else { -1 };
        }
    }
    0
}

fn valid_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| format!("ota open zip: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("ota read zip: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn read_manifest(dir: &Path) -> Option<OtaManifest> {
    let raw = fs::read_to_string(dir.join(MANIFEST_NAME)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Resolves whether the shell should boot from `<ota_dir>/current` or fall back to its embedded
/// bundle. Automatically rolls back if the previous launch left `booting` unconfirmed, or if the
/// installed native app (`native_version`) is now incompatible or newer than the staged OTA.
pub fn resolve_boot_root(ota_dir: &Path, native_version: &str) -> BootDecision {
    let current = ota_dir.join("current");
    let sentinel = ota_dir.join(BOOTING_SENTINEL);
    if !current.join("index.html").is_file() {
        let _ = fs::remove_file(&sentinel);
        return BootDecision {
            root: None,
            ota_version: None,
            rolled_back: false,
        };
    }
    if sentinel.exists() {
        // Previous boot with this OTA never confirmed healthy -> roll back cleanly.
        let _ = fs::remove_dir_all(&current);
        let _ = fs::remove_file(&sentinel);
        return BootDecision {
            root: None,
            ota_version: None,
            rolled_back: true,
        };
    }
    let Some(m) = read_manifest(&current) else {
        let _ = fs::remove_dir_all(&current);
        return BootDecision {
            root: None,
            ota_version: None,
            rolled_back: true,
        };
    };
    let compatible = compare_versions(native_version, &m.min_native) >= 0;
    let newer_than_native = compare_versions(&m.version, native_version) > 0;
    if !compatible || !newer_than_native {
        let _ = fs::remove_dir_all(&current);
        return BootDecision {
            root: None,
            ota_version: None,
            rolled_back: false,
        };
    }
    let _ = fs::create_dir_all(ota_dir);
    let _ = fs::write(&sentinel, m.version.as_bytes());
    BootDecision {
        root: Some(current),
        ota_version: Some(m.version),
        rolled_back: false,
    }
}

/// Marks the active OTA boot as healthy, disarming automatic rollback on the next launch.
pub fn confirm_boot(ota_dir: &Path) -> bool {
    let sentinel = ota_dir.join(BOOTING_SENTINEL);
    if sentinel.exists() {
        fs::remove_file(&sentinel).is_ok()
    } else {
        true
    }
}

/// Clears any staged/active OTA bundle so the shell serves its embedded bundle.
pub fn clear_ota(ota_dir: &Path) {
    for name in ["current", "staging", "backup"] {
        let _ = fs::remove_dir_all(ota_dir.join(name));
    }
    let _ = fs::remove_file(ota_dir.join(BOOTING_SENTINEL));
}

/// Reads active OTA version if currently installed and compatible with `native_version`.
pub fn active_version(ota_dir: &Path, native_version: &str) -> Option<String> {
    let current = ota_dir.join("current");
    if !current.join("index.html").is_file() {
        return None;
    }
    let m = read_manifest(&current)?;
    (compare_versions(native_version, &m.min_native) >= 0
        && compare_versions(&m.version, native_version) > 0)
        .then_some(m.version)
}

/// Marks the `booting` sentinel right before reloading the WebView onto an already staged OTA root.
pub fn mark_booting(ota_dir: &Path, version: &str) -> Result<(), String> {
    fs::create_dir_all(ota_dir).map_err(|e| format!("ota mkdir: {e}"))?;
    fs::write(ota_dir.join(BOOTING_SENTINEL), version.as_bytes())
        .map_err(|e| format!("ota write booting: {e}"))
}

/// Verifies `expected_sha256` against `zip_path`, safely unpacks it into `<ota_dir>/staging`,
/// validates `index.html`, writes `ota-manifest.json`, and atomically promotes to `current`.
pub fn install_zip(
    zip_path: &Path,
    ota_dir: &Path,
    version: &str,
    min_native: &str,
    expected_sha256: &str,
    native_version: &str,
) -> Result<OtaManifest, String> {
    if compare_versions(native_version, min_native) < 0 {
        return Err(format!(
            "web update {version} requires native v{min_native} (installed v{native_version})"
        ));
    }
    if !valid_hex_sha256(expected_sha256) {
        return Err("invalid expected sha256".into());
    }
    let actual = sha256_file_hex(zip_path)?;
    if !actual.eq_ignore_ascii_case(expected_sha256) {
        return Err(format!(
            "checksum mismatch: expected {}, got {actual}",
            expected_sha256.to_ascii_lowercase()
        ));
    }

    let file = File::open(zip_path).map_err(|e| format!("ota open archive: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("ota invalid zip: {e}"))?;

    let staging = ota_dir.join("staging");
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|e| format!("ota create staging: {e}"))?;

    let result = extract_archive(&mut archive, &staging);
    if let Err(e) = result {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }

    if !staging.join("index.html").is_file() {
        let _ = fs::remove_dir_all(&staging);
        return Err("ota archive missing index.html".into());
    }

    let manifest = OtaManifest {
        version: version.trim_start_matches(['v', 'V']).to_string(),
        min_native: min_native.trim_start_matches(['v', 'V']).to_string(),
        sha256: actual,
    };
    let manifest_json =
        serde_json::to_string_pretty(&manifest).map_err(|e| format!("ota serialize: {e}"))?;
    if let Err(e) = fs::write(staging.join(MANIFEST_NAME), manifest_json) {
        let _ = fs::remove_dir_all(&staging);
        return Err(format!("ota write manifest: {e}"));
    }

    // Atomic directory promotion: current -> backup, staging -> current, remove backup.
    let current = ota_dir.join("current");
    let backup = ota_dir.join("backup");
    let _ = fs::remove_dir_all(&backup);
    if current.exists() {
        fs::rename(&current, &backup).map_err(|e| format!("ota backup swap: {e}"))?;
    }
    if let Err(e) = fs::rename(&staging, &current) {
        if backup.exists() {
            let _ = fs::rename(&backup, &current);
        }
        let _ = fs::remove_dir_all(&staging);
        return Err(format!("ota promote staging: {e}"));
    }
    let _ = fs::remove_dir_all(&backup);
    let _ = fs::remove_file(ota_dir.join(BOOTING_SENTINEL));
    Ok(manifest)
}

fn extract_archive<R: Read + io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    staging: &Path,
) -> Result<(), String> {
    let mut total_bytes: u64 = 0;
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("ota zip entry {i}: {e}"))?;
        let Some(rel) = entry.enclosed_name().map(PathBuf::from) else {
            return Err(format!("ota unsafe zip path: {}", entry.name()));
        };
        if entry.unix_mode().is_some_and(|m| (m & 0o170000) == 0o120000) {
            return Err(format!("ota rejects symlink entry: {}", entry.name()));
        }
        let decl_size = entry.size();
        let is_dir = entry.is_dir();
        let out_path = staging.join(&rel);
        if is_dir {
            fs::create_dir_all(&out_path).map_err(|e| format!("ota mkdir {}: {e}", rel.display()))?;
            continue;
        }
        total_bytes = total_bytes
            .checked_add(decl_size)
            .ok_or_else(|| "ota size overflow".to_string())?;
        if total_bytes > MAX_EXTRACT_BYTES {
            return Err("ota archive exceeds size limit".into());
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("ota mkdir parent: {e}"))?;
        }
        let mut out = File::create(&out_path).map_err(|e| format!("ota create file: {e}"))?;
        let written = io::copy(&mut entry.take(MAX_EXTRACT_BYTES), &mut out)
            .map_err(|e| format!("ota copy file: {e}"))?;
        if written > decl_size && decl_size > 0 {
            return Err("ota entry exceeded declared size".into());
        }
    }
    Ok(())
}

// ------------------------------------------------------------------------------------------------
// Native shell C ABI helpers (ios-native/OpenNoteShell.m)

unsafe fn c_str_opt(p: *const c_char) -> Option<String> {
    (!p.is_null())
        .then(|| CStr::from_ptr(p).to_string_lossy().into_owned())
}

/// Resolves active boot web root (`<ota_dir>/current` or NULL for embedded `<App>.app/public`).
/// Writes installed OTA version (if active) into `out_version` (free via `opennote_ota_free`) and
/// sets `*out_rolled_back = true` if an unconfirmed OTA launch was rolled back.
#[no_mangle]
pub unsafe extern "C" fn opennote_ota_boot_root(
    ota_dir: *const c_char,
    native_ver: *const c_char,
    out_version: *mut *mut c_char,
    out_rolled_back: *mut bool,
) -> *mut c_char {
    if !out_version.is_null() {
        *out_version = std::ptr::null_mut();
    }
    if !out_rolled_back.is_null() {
        *out_rolled_back = false;
    }
    let (Some(dir), Some(ver)) = (c_str_opt(ota_dir), c_str_opt(native_ver)) else {
        return std::ptr::null_mut();
    };
    let decision = resolve_boot_root(Path::new(&dir), &ver);
    if !out_rolled_back.is_null() {
        *out_rolled_back = decision.rolled_back;
    }
    if let (Some(v), false) = (decision.ota_version, out_version.is_null()) {
        if let Ok(cs) = CString::new(v) {
            *out_version = cs.into_raw();
        }
    }
    decision
        .root
        .and_then(|p| CString::new(p.to_string_lossy().as_ref()).ok())
        .map_or(std::ptr::null_mut(), CString::into_raw)
}

#[no_mangle]
pub unsafe extern "C" fn opennote_ota_install_zip(
    zip_path: *const c_char,
    ota_dir: *const c_char,
    version: *const c_char,
    min_native: *const c_char,
    expected_sha256: *const c_char,
    native_ver: *const c_char,
    out_err: *mut *mut c_char,
) -> bool {
    if !out_err.is_null() {
        *out_err = std::ptr::null_mut();
    }
    let (Some(zip), Some(dir), Some(ver), Some(min_n), Some(sha), Some(nat)) = (
        c_str_opt(zip_path),
        c_str_opt(ota_dir),
        c_str_opt(version),
        c_str_opt(min_native),
        c_str_opt(expected_sha256),
        c_str_opt(native_ver),
    ) else {
        return false;
    };
    match install_zip(
        Path::new(&zip),
        Path::new(&dir),
        &ver,
        &min_n,
        &sha,
        &nat,
    ) {
        Ok(_) => true,
        Err(e) => {
            if !out_err.is_null() {
                if let Ok(cs) = CString::new(e) {
                    *out_err = cs.into_raw();
                }
            }
            false
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn opennote_ota_confirm(ota_dir: *const c_char) -> bool {
    c_str_opt(ota_dir).is_some_and(|d| confirm_boot(Path::new(&d)))
}

#[no_mangle]
pub unsafe extern "C" fn opennote_ota_mark_booting(
    ota_dir: *const c_char,
    version: *const c_char,
) -> bool {
    match (c_str_opt(ota_dir), c_str_opt(version)) {
        (Some(d), Some(v)) => mark_booting(Path::new(&d), &v).is_ok(),
        _ => false,
    }
}

#[no_mangle]
pub unsafe extern "C" fn opennote_ota_clear(ota_dir: *const c_char) {
    if let Some(d) = c_str_opt(ota_dir) {
        clear_ota(Path::new(&d));
    }
}

#[no_mangle]
pub unsafe extern "C" fn opennote_ota_active_version(
    ota_dir: *const c_char,
    native_ver: *const c_char,
) -> *mut c_char {
    let (Some(d), Some(n)) = (c_str_opt(ota_dir), c_str_opt(native_ver)) else {
        return std::ptr::null_mut();
    };
    active_version(Path::new(&d), &n)
        .and_then(|v| CString::new(v).ok())
        .map_or(std::ptr::null_mut(), CString::into_raw)
}

#[no_mangle]
pub unsafe extern "C" fn opennote_ota_free(p: *mut c_char) {
    if !p.is_null() {
        drop(CString::from_raw(p));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn make_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let f = File::create(path).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        let opt = SimpleFileOptions::default();
        for (name, body) in entries {
            zw.start_file(name, opt).unwrap();
            zw.write_all(body).unwrap();
        }
        zw.finish().unwrap();
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "opennote_ota_test_{label}_{}_{:?}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            ));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            TempDir(p)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn verify_extract_confirm_and_crash_rollback() {
        let tmp = TempDir::new("cycle");
        let zip_path = tmp.path().join("web.zip");
        let ota_dir = tmp.path().join("ota");
        make_zip(
            &zip_path,
            &[
                ("index.html", b"<!doctype html><html>ok</html>"),
                ("assets/app.js", b"console.log('v3.1.1');"),
            ],
        );
        let digest = sha256_file_hex(&zip_path).unwrap();

        // Wrong checksum fails cleanly before extraction.
        let bad = install_zip(&zip_path, &ota_dir, "3.1.1", "3.1.0", &"0".repeat(64), "3.1.0");
        assert!(bad.is_err());
        assert!(!ota_dir.join("current").exists());

        // Incompatible native version is rejected.
        let old_nat = install_zip(&zip_path, &ota_dir, "3.2.0", "3.2.0", &digest, "3.1.0");
        assert!(old_nat.is_err());

        // Valid SHA-256 and compatible native installs atomically.
        let ok = install_zip(&zip_path, &ota_dir, "3.1.1", "3.1.0", &digest, "3.1.0").unwrap();
        assert_eq!(ok.version, "3.1.1");

        // First boot selects OTA and plants booting sentinel.
        let b1 = resolve_boot_root(&ota_dir, "3.1.0");
        assert_eq!(b1.ota_version.as_deref(), Some("3.1.1"));
        assert!(!b1.rolled_back);
        assert!(ota_dir.join(BOOTING_SENTINEL).exists());

        // Confirm clears sentinel; subsequent boot keeps OTA.
        assert!(confirm_boot(&ota_dir));
        let b2 = resolve_boot_root(&ota_dir, "3.1.0");
        assert_eq!(b2.ota_version.as_deref(), Some("3.1.1"));

        // Unconfirmed boot leaves sentinel -> next launch rolls back automatically.
        let b3 = resolve_boot_root(&ota_dir, "3.1.0");
        assert!(b3.root.is_none());
        assert!(b3.rolled_back);
        assert!(!ota_dir.join("current").exists());
    }

    #[test]
    fn traversal_archive_is_rejected_and_native_upgrade_supersedes_ota() {
        let tmp = TempDir::new("sec");
        let bad_zip = tmp.path().join("evil.zip");
        let ota_dir = tmp.path().join("ota");
        make_zip(&bad_zip, &[("../../escape.txt", b"pwn")]);
        let bad_sha = sha256_file_hex(&bad_zip).unwrap();
        assert!(install_zip(&bad_zip, &ota_dir, "3.1.1", "3.1.0", &bad_sha, "3.1.0").is_err());

        let good_zip = tmp.path().join("good.zip");
        make_zip(&good_zip, &[("index.html", b"v3.1.1")]);
        let sha = sha256_file_hex(&good_zip).unwrap();
        install_zip(&good_zip, &ota_dir, "3.1.1", "3.1.0", &sha, "3.1.0").unwrap();

        // Native app upgraded to 3.2.0 via sideload -> older 3.1.1 OTA is dropped automatically.
        let d = resolve_boot_root(&ota_dir, "3.2.0");
        assert!(d.root.is_none());
        assert!(!ota_dir.join("current").exists());
    }
}
