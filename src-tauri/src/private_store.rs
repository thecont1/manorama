use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

// Renderer writes never include provenance, the dump declaration or its index.
const PRIVATE_FILES: &[&str] = &[
    "session.json",
    "catalogue.json",
    "providers.json",
    "library-prefs.json",
    "offline-library.json",
    "device.json",
];
const ROOTS_FILE: &str = "roots.json";
const DUMP_ROOTS_FILE: &str = "raw-dump-roots.json";

#[derive(Clone, Debug)]
pub(crate) struct StorePaths {
    pub config: PathBuf,
    pub store: PathBuf,
}

impl StorePaths {
    /// CLI isolation affects only app-owned documents. Roots remain in the old
    /// config directory unless --store is explicitly supplied; neither override
    /// is ever accepted over IPC.
    pub fn from_args(
        default: PathBuf,
        args: impl IntoIterator<Item = std::ffi::OsString>,
    ) -> Result<Self, String> {
        let mut paths = Self {
            config: default.clone(),
            store: default,
        };
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            let destination = if arg == "--config" {
                &mut paths.config
            } else if arg == "--store" {
                &mut paths.store
            } else {
                continue;
            };
            let path = PathBuf::from(args.next().ok_or("Missing isolation directory")?);
            if !path.is_absolute() {
                return Err("Isolation directories must be absolute".into());
            }
            *destination = path;
        }
        Ok(paths)
    }
    pub fn roots_path(&self) -> PathBuf {
        self.store.join(ROOTS_FILE)
    }
    pub fn raw_dump_roots_path(&self) -> PathBuf {
        self.config.join(DUMP_ROOTS_FILE)
    }
}

fn private_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if !PRIVATE_FILES.contains(&name) {
        return Err("Unknown private file".into());
    }
    Ok(app.state::<StorePaths>().config.join(name))
}

pub(crate) fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn remove_private(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn read_private_file(app: AppHandle, name: String) -> Result<Option<String>, String> {
    read_optional(&private_path(&app, &name)?)?
        .map(|bytes| String::from_utf8(bytes).map_err(|e| e.to_string()))
        .transpose()
}

/// Unique create-new temporary files cannot follow a leftover symlink or race
/// another writer. Event/source/catalogue writes additionally share one mutex.
pub(crate) fn write_0600(path: &Path, contents: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("Private file needs a parent")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("private"),
        uuid::Uuid::new_v4()
    ));
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&tmp).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        // Windows mirrors the POSIX per-file mode, not a directory rewrite:
        // the ACL lands on the temp file and survives the rename, so a
        // caller-selected --store directory keeps its own access policy.
        #[cfg(windows)]
        windows_private_file(&tmp)?;
        file.write_all(contents).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        #[cfg(not(windows))]
        fs::rename(&tmp, path).map_err(|e| e.to_string())?;
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Storage::FileSystem::{
                MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
            };
            let wide = |p: &Path| {
                p.as_os_str()
                    .encode_wide()
                    .chain(Some(0))
                    .collect::<Vec<_>>()
            };
            if unsafe {
                MoveFileExW(
                    wide(&tmp).as_ptr(),
                    wide(path).as_ptr(),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            } == 0
            {
                return Err(std::io::Error::last_os_error().to_string());
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

/// A protected DACL containing only the process user's SID. New temporary
/// files inherit it before bytes are written; no username/env lookup or shell.
#[cfg(windows)]
fn windows_current_user_sid() -> Result<String, String> {
    use std::ptr;
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Authorization::ConvertSidToStringSidW,
        Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER},
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };
    unsafe {
        let mut token = ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let result = (|| {
            let mut size = 0;
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut size);
            // Aligned storage for TOKEN_USER, including its variable-length SID.
            let mut buffer = vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
            if GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                size,
                &mut size,
            ) == 0
            {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let user = &*(buffer.as_ptr().cast::<TOKEN_USER>());
            let mut sid_text = ptr::null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut sid_text) == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let mut len = 0;
            while *sid_text.add(len) != 0 {
                len += 1;
            }
            let sid = String::from_utf16_lossy(std::slice::from_raw_parts(sid_text, len));
            LocalFree(sid_text.cast());
            Ok(sid)
        })();
        windows_sys::Win32::Foundation::CloseHandle(token);
        result
    }
}

#[cfg(windows)]
fn windows_private_file(file: &Path) -> Result<(), String> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Authorization::{
            ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
        },
        Security::{
            SetFileSecurityW, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        },
    };
    unsafe {
        let sid = windows_current_user_sid()?;
        let sddl: Vec<u16> = format!("D:P(A;OICI;FA;;;{sid})")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut descriptor = ptr::null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            ptr::null_mut(),
        ) == 0
        {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let path: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
        let ok = SetFileSecurityW(
            path.as_ptr(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        );
        let error = std::io::Error::last_os_error();
        LocalFree(descriptor.cast());
        if ok == 0 {
            Err(error.to_string())
        } else {
            Ok(())
        }
    }
}

// Restrict this file to the canonical snapshot shapes the writer emits.
// Authenticity is a separate check against the digest in the protected
// native record. Every validation below byte-matches a canonical
// reconstruction against the input: serde derives serialize fields in
// declaration order, so a reserialized struct only compares equal when the
// input carried exactly those keys in exactly that order with no extra
// keys and no decorative whitespace.
fn valid_envelope_v1(text: &str) -> bool {
    use base64::{engine::general_purpose::STANDARD, Engine};
    #[derive(serde::Deserialize, serde::Serialize)]
    #[serde(deny_unknown_fields)]
    struct Envelope {
        version: u8,
        nonce: String,
        ciphertext: String,
    }
    let Ok(value) = serde_json::from_str::<Envelope>(text) else {
        return false;
    };
    value.version == 1
        && STANDARD.decode(&value.nonce).is_ok_and(|b| b.len() == 12)
        && STANDARD
            .decode(&value.ciphertext)
            .is_ok_and(|b| b.len() >= 16)
        && serde_json::to_string(&value).is_ok_and(|canonical| canonical == text)
}

fn valid_wrapper_v3(text: &str) -> bool {
    #[derive(serde::Deserialize, serde::Serialize)]
    #[serde(deny_unknown_fields)]
    struct IndexEntry {
        #[serde(rename = "idHash")]
        id_hash: String,
        #[serde(rename = "proofHash")]
        proof_hash: String,
    }
    #[derive(serde::Deserialize, serde::Serialize)]
    #[serde(deny_unknown_fields)]
    struct Wrapper {
        version: u8,
        #[serde(rename = "rowCount", default, skip_serializing_if = "Option::is_none")]
        row_count: Option<u64>,
        index: Vec<IndexEntry>,
        envelope: String,
    }
    let hex_lower = |value: &str, len: usize| {
        value.len() == len && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    let Ok(value) = serde_json::from_str::<Wrapper>(text) else {
        return false;
    };
    if value.version != 3 {
        return false;
    }
    // rowCount is a JavaScript-safe non-negative integer covering at least
    // the indexed rows.
    if let Some(count) = value.row_count {
        if count > 9007199254740991 || count < value.index.len() as u64 {
            return false;
        }
    }
    let mut previous: Option<&str> = None;
    for entry in &value.index {
        if !hex_lower(&entry.id_hash, 32) || !hex_lower(&entry.proof_hash, 64) {
            return false;
        }
        if let Some(before) = previous {
            if entry.id_hash.as_str() <= before {
                return false;
            }
        }
        previous = Some(&entry.id_hash);
    }
    if !valid_envelope_v1(&value.envelope) {
        return false;
    }
    serde_json::to_string(&value).is_ok_and(|canonical| canonical == text)
}

/// One payload inside a v2 transition container: either a raw canonical v1
/// envelope or a canonical v3 wrapper — never another container.
fn valid_payload(text: &str) -> bool {
    valid_envelope_v1(text) || valid_wrapper_v3(text)
}

fn valid_container_v2(text: &str) -> bool {
    #[derive(serde::Deserialize, serde::Serialize)]
    #[serde(deny_unknown_fields)]
    struct Container {
        version: u8,
        current: String,
        previous: String,
    }
    let Ok(value) = serde_json::from_str::<Container>(text) else {
        return false;
    };
    value.version == 2
        && value.current != value.previous
        && valid_payload(&value.current)
        && valid_payload(&value.previous)
        && serde_json::to_string(&value).is_ok_and(|canonical| canonical == text)
}

fn valid_snapshot(text: &str) -> bool {
    valid_envelope_v1(text) || valid_wrapper_v3(text) || valid_container_v2(text)
}

#[tauri::command]
pub fn write_private_file(app: AppHandle, name: String, contents: String) -> Result<(), String> {
    if name == "offline-library.json" && !valid_snapshot(&contents) {
        return Err("Invalid Library snapshot envelope".into());
    }
    let path = private_path(&app, &name)?;
    let state = app.state::<crate::event_clustering::EventState>();
    let state = state.0.lock().map_err(|e| e.to_string())?;
    if name == "catalogue.json" {
        state.guard_catalogue(&contents)?;
    }
    write_0600(&path, contents.as_bytes())
}

pub(crate) fn roots_at(paths: &StorePaths) -> Result<Vec<String>, String> {
    match read_optional(&paths.roots_path())? {
        Some(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        None => Ok(vec![]),
    }
}

// Caller holds EventState: source declaration and gallery commits cannot race.
pub(crate) fn record_roots(paths: &StorePaths, selected: &[PathBuf]) -> Result<(), String> {
    let mut roots = roots_at(paths)?;
    for root in selected {
        let text = root.to_str().ok_or("Root path is not UTF-8")?;
        if !roots
            .iter()
            .any(|saved| crate::same_path(Path::new(saved), root))
        {
            roots.push(text.to_owned());
        }
    }
    write_0600(
        &paths.roots_path(),
        &serde_json::to_vec(&roots).map_err(|e| e.to_string())?,
    )
}

pub(crate) fn saved_gallery_roots(app: &AppHandle) -> Vec<String> {
    roots_at(&app.state::<StorePaths>()).unwrap_or_default()
}

pub(crate) fn raw_dump_roots_at(paths: &StorePaths) -> Result<Vec<String>, String> {
    match read_optional(&paths.raw_dump_roots_path())? {
        Some(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        None => Ok(vec![]),
    }
}

// Dump approval survives clearing the declaration but never becomes a renderer
// filesystem or asset-protocol grant.
pub(crate) fn record_raw_dump_root(paths: &StorePaths, selected: &Path) -> Result<(), String> {
    let mut roots = raw_dump_roots_at(paths)?;
    let text = selected
        .to_str()
        .ok_or("Root path is not UTF-8")?
        .to_owned();
    if !roots
        .iter()
        .any(|saved| crate::same_path(Path::new(saved), selected))
    {
        roots.push(text);
    }
    write_0600(
        &paths.raw_dump_roots_path(),
        &serde_json::to_vec(&roots).map_err(|e| e.to_string())?,
    )
}

#[tauri::command]
pub fn delete_private_file(app: AppHandle, name: String) -> Result<(), String> {
    let path = private_path(&app, &name)?;
    let state = app.state::<crate::event_clustering::EventState>();
    let _guard = state.0.lock().map_err(|e| e.to_string())?;
    remove_private(&path)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_canonical_envelopes_in_the_snapshot_slot() {
        let good =
            r#"{"version":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AQEBAQEBAQEBAQEBAQEBAQ=="}"#;
        assert!(valid_snapshot(good));
        assert!(!valid_snapshot("plaintext"));
        assert!(!valid_snapshot(&good.replace("AAAAAAAAAAAAAAAA", "AAAA")));
        assert!(!valid_snapshot(
            &good.replace("AQEBAQEBAQEBAQEBAQEBAQ==", "AAAA")
        ));
        assert!(!valid_snapshot(
            &good.replace("{", "{\"title\":\"example\",")
        ));
        assert!(!valid_snapshot(&good.replace("{", "{\"version\":1,")));
    }
    fn v1_envelope() -> String {
        r#"{"version":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AQEBAQEBAQEBAQEBAQEBAQ=="}"#.to_owned()
    }
    fn v3_wrapper() -> String {
        format!(
            r#"{{"version":3,"rowCount":4,"index":[{{"idHash":"{}","proofHash":"{}"}},{{"idHash":"{}","proofHash":"{}"}}],"envelope":{}}}"#,
            "0".repeat(32),
            "a".repeat(64),
            "1".repeat(32),
            "b".repeat(64),
            serde_json::to_string(&v1_envelope()).unwrap(),
        )
    }
    fn v3_wrapper_without_count() -> String {
        format!(
            r#"{{"version":3,"index":[{{"idHash":"{}","proofHash":"{}"}}],"envelope":{}}}"#,
            "0".repeat(32),
            "a".repeat(64),
            serde_json::to_string(&v1_envelope()).unwrap(),
        )
    }
    fn v2_container() -> String {
        let current = v3_wrapper();
        let previous = v1_envelope();
        format!(
            r#"{{"version":2,"current":{},"previous":{}}}"#,
            serde_json::to_string(&current).unwrap(),
            serde_json::to_string(&previous).unwrap(),
        )
    }
    #[test]
    fn canonical_v3_wrappers_and_v2_containers_pass_the_snapshot_gate() {
        assert!(valid_snapshot(&v1_envelope()));
        assert!(valid_snapshot(&v3_wrapper()));
        assert!(valid_snapshot(&v3_wrapper_without_count()));
        assert!(valid_snapshot(&v2_container()));
    }
    #[test]
    fn noncanonical_or_corrupt_wrappers_and_containers_are_refused() {
        let wrapper = v3_wrapper();
        // Key order is part of the canonical form.
        assert!(!valid_snapshot(&wrapper.replace(
            &format!(r#"{{"idHash":"{}","proofHash":"{}"}}"#, "0".repeat(32), "a".repeat(64)),
            &format!(r#"{{"proofHash":"{}","idHash":"{}"}}"#, "a".repeat(64), "0".repeat(32)),
        )));
        // Extra keys are refused, at the wrapper and the entry level.
        assert!(!valid_snapshot(&wrapper.replacen(r#"{"version":3,"#, r#"{"version":3,"extra":0,"#, 1)));
        assert!(!valid_snapshot(&wrapper.replacen(
            &format!(r#"{{"idHash":"{}","proofHash":"{}"}}"#, "0".repeat(32), "a".repeat(64)),
            &format!(r#"{{"idHash":"{}","proofHash":"{}","title":"x"}}"#, "0".repeat(32), "a".repeat(64)),
            1,
        )));
        // rowCount must cover the index.
        assert!(!valid_snapshot(&wrapper.replace(r#""rowCount":4"#, r#""rowCount":1"#)));
        // Unsorted and duplicate indexes are refused.
        let unsorted = v3_wrapper().replacen(&format!(r#"{}"#, "0".repeat(32)), &format!(r#"{}"#, "2".repeat(32)), 1);
        assert!(!valid_snapshot(&unsorted));
        let duplicate = v3_wrapper().replacen(&format!(r#"{}"#, "1".repeat(32)), &format!(r#"{}"#, "0".repeat(32)), 1);
        assert!(!valid_snapshot(&duplicate));
        // Bad hash shapes are refused.
        assert!(!valid_snapshot(&wrapper.replace(&"0".repeat(32), &"0".repeat(31))));
        assert!(!valid_snapshot(&wrapper.replace(&"a".repeat(64), &"a".repeat(63))));
        assert!(!valid_snapshot(&wrapper.replace(&"0".repeat(32), &"A".repeat(32))));
        // The envelope must itself be a canonical v1 envelope.
        assert!(!valid_snapshot(&wrapper.replace(
            &serde_json::to_string(&v1_envelope()).unwrap(),
            &serde_json::to_string(r#"{"version":1,"nonce":"AAAA","ciphertext":"AAAA"}"#).unwrap(),
        )));
        assert!(!valid_snapshot(&wrapper.replace(
            &serde_json::to_string(&v1_envelope()).unwrap(),
            &serde_json::to_string("not json").unwrap(),
        )));
        // Whitespace anywhere breaks the byte-exact canonical form.
        assert!(!valid_snapshot(&wrapper.replacen(r#"{"version":3,"#, r#"{ "version":3,"#, 1)));
    }
    #[test]
    fn corrupt_v2_containers_are_refused() {
        let container = v2_container();
        // version must be exactly 2.
        assert!(!valid_snapshot(&container.replacen(r#"{"version":2,"#, r#"{"version":3,"#, 1)));
        // current and previous must differ.
        let same = format!(
            r#"{{"version":2,"current":{},"previous":{}}}"#,
            serde_json::to_string(&v1_envelope()).unwrap(),
            serde_json::to_string(&v1_envelope()).unwrap(),
        );
        assert!(!valid_snapshot(&same));
        // Neither payload may nest another v2 container.
        let nested = format!(
            r#"{{"version":2,"current":{},"previous":{}}}"#,
            serde_json::to_string(&v2_container()).unwrap(),
            serde_json::to_string(&v1_envelope()).unwrap(),
        );
        assert!(!valid_snapshot(&nested));
        // Payloads must be valid v1 or v3 forms, not arbitrary strings.
        let garbage = format!(
            r#"{{"version":2,"current":{},"previous":{}}}"#,
            serde_json::to_string("garbage").unwrap(),
            serde_json::to_string(&v1_envelope()).unwrap(),
        );
        assert!(!valid_snapshot(&garbage));
        // Key order and extra keys are part of the canonical form. This
        // container keeps version/current/previous and both payloads intact —
        // only their object-key order is noncanonical.
        let reordered = format!(
            r#"{{"current":{},"version":2,"previous":{}}}"#,
            serde_json::to_string(&v3_wrapper()).unwrap(),
            serde_json::to_string(&v1_envelope()).unwrap(),
        );
        assert!(!valid_snapshot(&reordered));
        assert!(!valid_snapshot(&container.replacen(r#"{"version":2,"#, r#"{"version":2,"extra":1,"#, 1)));
        // Outright garbage is refused.
        assert!(!valid_snapshot("plaintext"));
        assert!(!valid_snapshot(r#"{"version":2,"current":1,"previous":2}"#));
    }
    #[test]
    fn isolated_directories_do_not_mix_config_and_provenance() {
        let tmp = tempfile::tempdir().unwrap();
        let default = tmp.path().join("default");
        let config = tmp.path().join("config");
        let store = tmp.path().join("store");
        let paths = StorePaths::from_args(
            default.clone(),
            [
                "--config".into(),
                config.clone().into(),
                "--store".into(),
                store.clone().into(),
            ],
        )
        .unwrap();
        write_0600(&paths.config.join("events-index.json"), b"private").unwrap();
        record_roots(&paths, &[tmp.path().to_path_buf()]).unwrap();
        assert!(config.join("events-index.json").exists());
        assert!(store.join("roots.json").exists());
        assert!(!config.join("roots.json").exists());
        assert!(!default.exists());
        assert_eq!(
            StorePaths::from_args(default.clone(), ["--config".into(), config.into()])
                .unwrap()
                .store,
            default
        );
        assert!(
            StorePaths::from_args(tmp.path().into(), ["--config".into(), "relative".into()])
                .is_err()
        );
    }
    #[test]
    fn native_documents_are_not_renderer_writable() {
        for name in [
            "roots.json",
            "raw-dump-roots.json",
            "raw-dump.json",
            "events-index.json",
            "../session.json",
        ] {
            assert!(!PRIVATE_FILES.contains(&name));
        }
    }
    #[cfg(windows)]
    #[test]
    fn windows_file_keeps_user_only_acl_and_parent_is_untouched() {
        use std::{os::windows::ffi::OsStrExt, ptr};
        use windows_sys::Win32::{
            Foundation::LocalFree,
            Security::Authorization::{
                ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertStringSidToSidW,
                SDDL_REVISION_1,
            },
            Security::{
                EqualSid, GetAce, GetFileSecurityW, GetSecurityDescriptorDacl, ACCESS_ALLOWED_ACE,
                DACL_SECURITY_INFORMATION,
            },
        };
        let read_sddl = |path: &Path| -> (String, Vec<usize>) {
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            unsafe {
                let mut size = 0;
                GetFileSecurityW(
                    wide.as_ptr(),
                    DACL_SECURITY_INFORMATION,
                    ptr::null_mut(),
                    0,
                    &mut size,
                );
                let mut bytes =
                    vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
                assert_ne!(
                    GetFileSecurityW(
                        wide.as_ptr(),
                        DACL_SECURITY_INFORMATION,
                        bytes.as_mut_ptr().cast(),
                        size,
                        &mut size
                    ),
                    0
                );
                let mut text = ptr::null_mut();
                assert_ne!(
                    ConvertSecurityDescriptorToStringSecurityDescriptorW(
                        bytes.as_ptr() as *mut _,
                        SDDL_REVISION_1,
                        DACL_SECURITY_INFORMATION,
                        &mut text,
                        ptr::null_mut()
                    ),
                    0
                );
                let mut len = 0;
                while *text.add(len) != 0 {
                    len += 1;
                }
                let sddl = String::from_utf16_lossy(std::slice::from_raw_parts(text, len));
                LocalFree(text.cast());
                (sddl, bytes)
            }
        };
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().join("private");
        let file = parent.join("index.json");
        write_0600(&file, b"first").unwrap();
        write_0600(&file, b"replacement").unwrap();
        let sid = windows_current_user_sid().unwrap();
        let sid: Vec<u16> = sid.encode_utf16().chain(Some(0)).collect();
        let mut expected_sid = ptr::null_mut();
        unsafe {
            assert_ne!(ConvertStringSidToSidW(sid.as_ptr(), &mut expected_sid), 0);
        }
        // The file itself carries exactly one ACE, for the current user —
        // the Windows mirror of the POSIX 0600 mode.
        let (sddl, mut bytes) = read_sddl(&file);
        assert_eq!(sddl.matches("(A;").count(), 1, "{sddl}");
        assert_eq!(sddl.matches("(").count(), 1, "{sddl}");
        unsafe {
            let mut present = 0;
            let mut dacl = ptr::null_mut();
            let mut defaulted = 0;
            assert_ne!(
                GetSecurityDescriptorDacl(
                    bytes.as_mut_ptr().cast(),
                    &mut present,
                    &mut dacl,
                    &mut defaulted
                ),
                0
            );
            assert_ne!(present, 0, "{sddl}");
            let mut ace = ptr::null_mut();
            assert_ne!(GetAce(dacl, 0, &mut ace), 0, "{sddl}");
            let ace = &*ace.cast::<ACCESS_ALLOWED_ACE>();
            assert_ne!(
                EqualSid(expected_sid, &ace.SidStart as *const u32 as *mut _),
                0,
                "{sddl}"
            );
            LocalFree(expected_sid.cast());
        }
        // The parent directory is not ours to lock down — a caller-selected
        // --store directory keeps its own policy. Its ACL must be byte-for-byte
        // what a plain newly created sibling directory carries.
        let control = temp.path().join("control");
        fs::create_dir_all(&control).unwrap();
        let (parent_sddl, _) = read_sddl(&parent);
        let (control_sddl, _) = read_sddl(&control);
        assert_eq!(parent_sddl, control_sddl);
    }

    #[test]
    fn writer_replaces_complete_documents_and_leaves_no_temp() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("private.json");
        write_0600(&path, b"long document").unwrap();
        write_0600(&path, b"new").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
