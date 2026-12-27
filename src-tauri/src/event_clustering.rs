//! Rust-owned raw-dump policy. No renderer paths, pixel decoding, provider
//! mutation or network access. The portable core owns metadata and grouping.
use crate::private_store::{self, StorePaths};
use crate::same_path;
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, Metadata, OpenOptions};
use manorama_events::{
    fs_scan, Calendar, ClusteringConfig, EventCluster, EventClusterer, EventIndex,
    SourceFingerprint,
};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, Weak,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    http::{header, Method, Request, Response, StatusCode},
    AppHandle, Emitter, Manager, Runtime, UriSchemeContext, UriSchemeResponder,
};
use tauri_plugin_dialog::DialogExt;

const DECLARATION_FILE: &str = "raw-dump.json";
const INDEX_FILE: &str = "events-index.json";
const CHANGED_EVENT: &str = "manorama://raw-dump-changed";
const DEBOUNCE: Duration = Duration::from_millis(350);
const HEADER_LIMIT: u64 = 4 * 1024 * 1024;
pub(crate) const EVENT_SCHEME: &str = "manorama-event";
const ASSET_LEASE_LIMIT: usize = 256;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct FileIdentity {
    device: u64,
    inode: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Declaration {
    root_path: PathBuf,
    #[serde(default)]
    root_identity: Option<FileIdentity>,
    source_id: String,
    label: String,
    #[serde(default)]
    indexed_zone: Option<String>,
}

// The device UUID survives clearing a source, without touching the Keychain or
// the renderer-owned device record. A source UUID changes with each new pick.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedDeclaration {
    device_id: String,
    source: Option<Declaration>,
}

/// The persisted scan cache carries the zone that interpreted its undated EXIF
/// fields. A declaration/index pair that disagrees is a cache miss, never a
/// reuse of timestamps parsed against the wrong zone.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIndex {
    indexed_zone: String,
    /// Absent from files written before folders stopped separating events.
    #[serde(default)]
    grouping: u32,
    index: EventIndex,
}

pub(crate) struct EventState(pub Arc<Mutex<Inner>>);

#[derive(Default)]
struct AssetLeases {
    order: VecDeque<String>,
    entries: HashMap<String, VerifiedAsset>,
}

impl AssetLeases {
    fn insert(&mut self, token: String, asset: VerifiedAsset) {
        if self.entries.insert(token.clone(), asset).is_none() {
            self.order.push_back(token);
        }
        while self.order.len() > ASSET_LEASE_LIMIT {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
    }

    fn get(&self, token: &str) -> Option<&VerifiedAsset> {
        self.entries.get(token)
    }

    fn clear(&mut self) {
        self.order.clear();
        self.entries.clear();
    }
}

#[derive(Clone)]
struct VerifiedAsset {
    generation: u64,
    root_identity: FileIdentity,
    member: VerifiedMember,
}

#[derive(Clone)]
struct VerifiedMember {
    parent: Arc<Dir>,
    name: PathBuf,
    identity: FileIdentity,
    mime: &'static str,
    ancestors: Vec<(PathBuf, FileIdentity)>,
}

pub(crate) struct Inner {
    pub paths: StorePaths,
    device_id: String,
    source: Option<Declaration>,
    index: Option<EventIndex>,
    generation: u64,
    scan_sequence: u64,
    watcher: Option<DumpWatcher>,
    assets: AssetLeases,
}

impl EventState {
    // Loading the real declaration can repair files, open the source and
    // restore a watcher. A cold, unverified webview needs none of those.
    pub fn locked(paths: StorePaths) -> Self {
        Self(Arc::new(Mutex::new(Inner {
            paths,
            device_id: String::new(),
            source: None,
            index: None,
            generation: 0,
            scan_sequence: 0,
            watcher: None,
            assets: AssetLeases::default(),
        })))
    }

    pub fn set_online(&self, online: bool, app: AppHandle) -> Result<(), String> {
        let mut current = self.0.lock().map_err(|e| e.to_string())?;
        if online != current.device_id.is_empty() {
            return Ok(());
        }
        let next = if online {
            Self::load(current.paths.clone())?
        } else {
            Self::locked(current.paths.clone())
        };
        let mut next = Arc::try_unwrap(next.0)
            .map_err(|_| "Unexpected shared event state")?
            .into_inner()
            .map_err(|e| e.to_string())?;
        next.generation = current.generation + 1;
        next.scan_sequence = current.scan_sequence + 1;
        *current = next;
        drop(current);
        if online {
            self.restore_watcher(app)?;
        }
        Ok(())
    }

    pub fn load(paths: StorePaths) -> Result<Self, String> {
        let fresh = || SavedDeclaration {
            device_id: uuid::Uuid::new_v4().to_string(),
            source: None,
        };
        // A corrupt declaration must not take the whole desktop shell down:
        // the source simply becomes unconfigured, exactly as if never chosen.
        let saved = match private_store::read_optional(&paths.config.join(DECLARATION_FILE))? {
            Some(bytes) => serde_json::from_slice::<SavedDeclaration>(&bytes)
                .ok()
                .filter(|saved| uuid::Uuid::parse_str(&saved.device_id).is_ok())
                .unwrap_or_else(fresh),
            None => fresh(),
        };
        let mut inner = Inner {
            paths,
            device_id: saved.device_id,
            source: saved.source,
            index: None,
            generation: 0,
            scan_sequence: 0,
            watcher: None,
            assets: AssetLeases::default(),
        };
        if let Some(source) = &inner.source {
            let approved = private_store::raw_dump_roots_at(&inner.paths)
                .map(|roots| {
                    roots
                        .iter()
                        .any(|root| crate::same_path(Path::new(root), &source.root_path))
                })
                .unwrap_or(false);
            if !approved
                || source.root_identity.is_none()
                || uuid::Uuid::parse_str(&source.source_id).is_err()
            {
                inner.source = None;
                private_store::remove_private(&inner.paths.config.join(INDEX_FILE))?;
                inner.save_declaration()?;
            } else {
                if let Err(error) = guard_dump_candidate(&inner.paths, &source.root_path) {
                    eprintln!("raw dump declaration disabled: {error}");
                    inner.source = None;
                    let _ = private_store::remove_private(&inner.paths.config.join(INDEX_FILE));
                    let _ = inner.save_declaration();
                } else {
                    let bytes = private_store::read_optional(&inner.paths.config.join(INDEX_FILE))?;
                    inner.index = bytes.as_deref().and_then(|bytes| {
                        let stored = serde_json::from_slice::<StoredIndex>(bytes).ok()?;
                        if Some(stored.indexed_zone.as_str()) != source.indexed_zone.as_deref() {
                            return None;
                        }
                        (stored.grouping == manorama_events::GROUPING_VERSION
                            && stored.index.schema_version == manorama_events::SCHEMA_VERSION
                            && stored.index.matches(&inner.device_id, &source.source_id)
                            && stored.index.encode().is_ok()
                            && stored.index.source.source_kind == EventIndex::FOLDER_SOURCE_KIND
                            && stored.index.source.label == source.label
                            && stored.index.config == ClusteringConfig::default())
                        .then_some(stored.index)
                    });
                    if bytes.is_some() && inner.index.is_none() {
                        private_store::remove_private(&inner.paths.config.join(INDEX_FILE))?;
                    }
                }
            }
        } else {
            // A crash after clearing the declaration but before index deletion
            // must not restore even a correctly encoded old-source cache.
            private_store::remove_private(&inner.paths.config.join(INDEX_FILE))?;
        }
        Ok(Self(Arc::new(Mutex::new(inner))))
    }

    pub fn restore_watcher(&self, app: AppHandle) -> Result<(), String> {
        let mut inner = self.0.lock().map_err(|e| e.to_string())?;
        if let Some(source) = &inner.source {
            if open_source_root(source).is_ok() {
                install_watcher(&mut inner, Arc::downgrade(&self.0), app);
            }
        }
        Ok(())
    }
}

fn open_root(root: &Path) -> Result<Dir, String> {
    Dir::open_ambient_dir(root, cap_std::ambient_authority())
        .map_err(|_| "Raw dump is unavailable".into())
}

fn root_path_identity(root: &Path) -> Result<FileIdentity, String> {
    let metadata = std::fs::symlink_metadata(root).map_err(|_| "Raw dump is unavailable")?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("Raw dump is unavailable".into());
    }
    #[cfg(unix)]
    {
        Ok(FileIdentity {
            device: std::os::unix::fs::MetadataExt::dev(&metadata),
            inode: std::os::unix::fs::MetadataExt::ino(&metadata),
        })
    }
    #[cfg(windows)]
    {
        let dir = Dir::open_ambient_dir(root, cap_std::ambient_authority())
            .map_err(|_| "Raw dump is unavailable")?;
        let metadata = dir.dir_metadata().map_err(|_| "Raw dump is unavailable")?;
        FileIdentity::from_handle(&metadata)
    }
}

fn open_source_root(source: &Declaration) -> Result<Dir, String> {
    let expected = source
        .root_identity
        .ok_or("Raw dump grant must be selected again")?;
    if root_path_identity(&source.root_path)? != expected {
        return Err("Raw dump changed since it was selected".into());
    }
    let root = open_root(&source.root_path)?;
    let actual =
        FileIdentity::from_handle(&root.dir_metadata().map_err(|_| "Raw dump is unavailable")?)?;
    if actual != expected {
        return Err("Raw dump changed since it was selected".into());
    }
    Ok(root)
}

fn catalogue_roots(contents: &str) -> Result<Vec<PathBuf>, String> {
    let body: serde_json::Value =
        serde_json::from_str(contents).map_err(|_| "Invalid catalogue".to_string())?;
    let galleries = body
        .get("galleries")
        .and_then(|v| v.as_array())
        .ok_or("Invalid catalogue galleries")?;
    galleries
        .iter()
        .filter(|gallery| {
            // A scan-referenced record owns no folder: its rootPath is a
            // creation-time hint at most — never read for serving — so the
            // dump-collision guard has nothing to guard against it. Without
            // the exemption, linking a selection (whose hint IS the dump)
            // poisons every catalogue write from then on.
            gallery
                .get("reference")
                .and_then(|r| r.get("kind"))
                .and_then(|k| k.as_str())
                != Some("event-scan")
        })
        .map(|gallery| {
            gallery
                .get("rootPath")
                .and_then(|v| v.as_str())
                .filter(|path| !path.is_empty())
                .map(PathBuf::from)
                .ok_or_else(|| "Invalid gallery root".into())
        })
        .collect()
}

fn guard_dump_candidate(paths: &StorePaths, root: &Path) -> Result<(), String> {
    if let Some(bytes) = private_store::read_optional(&paths.config.join("catalogue.json"))? {
        let contents = std::str::from_utf8(&bytes).map_err(|_| "Invalid catalogue")?;
        if catalogue_roots(contents)?
            .iter()
            .any(|gallery| crate::same_path(gallery, root))
        {
            return Err("A curated gallery cannot also be the raw dump".into());
        }
    }
    Ok(())
}

impl Inner {
    pub fn guard_gallery_roots(&self, roots: &[PathBuf]) -> Result<(), String> {
        if self.source.as_ref().is_some_and(|source| {
            roots
                .iter()
                .any(|root| crate::same_path(root, &source.root_path))
        }) {
            return Err("The raw dump cannot also be a curated gallery".into());
        }
        Ok(())
    }
    pub fn guard_catalogue(&self, contents: &str) -> Result<(), String> {
        // Parse even when unconfigured: corrupt catalogue input must not become
        // a declaration that a later picker silently overlooks.
        self.guard_gallery_roots(&catalogue_roots(contents)?)
    }
    fn save_declaration(&self) -> Result<(), String> {
        let saved = SavedDeclaration {
            device_id: self.device_id.clone(),
            source: self.source.clone(),
        };
        private_store::write_0600(
            &self.paths.config.join(DECLARATION_FILE),
            &serde_json::to_vec(&saved).map_err(|e| e.to_string())?,
        )
    }
    fn replace_source(&mut self, picked: &Path) -> Result<PickReply, String> {
        let picked_root = open_root(picked)?;
        let root_identity = FileIdentity::from_handle(
            &picked_root
                .dir_metadata()
                .map_err(|_| "Raw dump is unavailable")?,
        )?;
        let root = std::fs::canonicalize(picked).map_err(|_| "Raw dump is unavailable")?;
        if root_path_identity(&root)? != root_identity {
            return Err("Raw dump changed while it was selected".into());
        }
        guard_dump_candidate(&self.paths, &root)?;
        let label = root
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Raw dump")
            .chars()
            .filter(|c| !c.is_control())
            .take(120)
            .collect::<String>();
        let label = if label.trim().is_empty() {
            "Raw dump".into()
        } else {
            label.trim().to_owned()
        };
        // The picker grants access only to this declaration. Generic renderer
        // fs and asset scopes never include the raw dump.
        private_store::record_raw_dump_root(&self.paths, &root)?;
        self.generation += 1;
        self.assets.clear();
        self.watcher = None;
        self.index = None;
        self.source = Some(Declaration {
            root_path: root.clone(),
            root_identity: Some(root_identity),
            source_id: uuid::Uuid::new_v4().to_string(),
            label: label.clone(),
            indexed_zone: None,
        });
        // Invalidate before writing a new declaration; a late scan is now barred
        // even if a disk failure makes this command reject.
        private_store::remove_private(&self.paths.config.join(INDEX_FILE))?;
        self.save_declaration()?;
        Ok(PickReply {
            label,
            item_count: 0,
            root_path: root,
        })
    }
    fn clear(&mut self) -> Result<(), String> {
        self.generation += 1;
        self.watcher = None;
        self.source = None;
        self.index = None;
        self.assets.clear();
        // Forget only this source; its selection was never a generic renderer grant.
        let saved = self.save_declaration();
        let removed = private_store::remove_private(&self.paths.config.join(INDEX_FILE));
        saved.and(removed)
    }
    fn status(&mut self) -> StatusReply {
        if let Some(source) = &self.source {
            // Only the root is opened: no recursive enumeration or photo reads.
            let available = open_source_root(source).is_ok();
            StatusReply {
                configured: true,
                label: Some(source.label.clone()),
                is_available: available,
                last_indexed_at: self
                    .index
                    .as_ref()
                    .map(|i| i.source.last_indexed_at * 1000.0),
                event_count: self.index.as_ref().map_or(0, |i| i.events.len()),
            }
        } else {
            StatusReply {
                configured: false,
                label: None,
                is_available: false,
                last_indexed_at: None,
                event_count: 0,
            }
        }
    }
    fn begin_scan(&mut self, force: bool, zone: String) -> Result<ScanTicket, String> {
        let source = self.source.clone().ok_or("No raw dump configured")?;
        open_source_root(&source)?;
        self.scan_sequence += 1;
        let cache = if !force && source.indexed_zone.as_deref() == Some(&zone) {
            self.index.clone()
        } else {
            None
        };
        Ok(ScanTicket {
            generation: self.generation,
            sequence: self.scan_sequence,
            device_id: self.device_id.clone(),
            source,
            cache,
            zone,
        })
    }
    fn finish_scan(
        &mut self,
        ticket: &ScanTicket,
        index: EventIndex,
        reads: usize,
    ) -> Result<ScanReply, String> {
        if self.generation != ticket.generation || self.scan_sequence != ticket.sequence {
            return Err("Raw dump changed during scan".into());
        }
        open_source_root(&ticket.source)?;
        let stored = StoredIndex {
            indexed_zone: ticket.zone.clone(),
            grouping: manorama_events::GROUPING_VERSION,
            index: index.clone(),
        };
        private_store::write_0600(
            &self.paths.config.join(INDEX_FILE),
            &serde_json::to_vec(&stored).map_err(|e| e.to_string())?,
        )?;
        let previous_zone = self
            .source
            .as_ref()
            .and_then(|source| source.indexed_zone.clone());
        if let Some(source) = &mut self.source {
            source.indexed_zone = Some(ticket.zone.clone());
        }
        if let Err(error) = self.save_declaration() {
            if let Some(source) = &mut self.source {
                source.indexed_zone = previous_zone;
            }
            return Err(error);
        }
        let mut reply = scan_reply(&index, &ticket.source.root_path, reads);
        if manorama_events::PLACES_ENABLED {
            if let Ok(calendar) = Calendar::iana(&ticket.zone) {
                let items: Vec<_> = index.item_cache.values().cloned().collect();
                manorama_events::annotate_places(&mut reply.clusters, &index.events, &items, calendar);
            }
        }
        self.index = Some(index);
        Ok(reply)
    }
}

struct ScanTicket {
    generation: u64,
    sequence: u64,
    device_id: String,
    source: Declaration,
    cache: Option<EventIndex>,
    zone: String,
}
impl ScanTicket {
    fn run(&self) -> Result<(EventIndex, usize), String> {
        let root = open_source_root(&self.source)?;
        let calendar = Calendar::iana(&self.zone).map_err(|e| e.to_string())?;
        let config = ClusteringConfig::default();
        let scan = fs_scan::scan_open_root(
            &root,
            &self.source.root_path,
            self.cache.as_ref(),
            &calendar,
        )
        .map_err(|_| "Raw dump is unavailable or could not be scanned".to_string())?;
        let items = scan.item_cache.values().cloned().collect::<Vec<_>>();
        let result = EventClusterer::new(&self.source.source_id, config.clone(), calendar)
            .map_err(|e| e.to_string())?
            .cluster(&items)
            .map_err(|e| e.to_string())?;
        let source = SourceFingerprint {
            device_id: self.device_id.clone(),
            source_id: self.source.source_id.clone(),
            source_kind: EventIndex::FOLDER_SOURCE_KIND.into(),
            label: self.source.label.clone(),
            last_indexed_at: 0.0,
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_secs_f64();
        let index = EventIndex::new(source, config)
            .applying(&result, scan.item_cache, now)
            .map_err(|e| e.to_string())?;
        open_source_root(&self.source)?;
        Ok((index, scan.metadata_read_count))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatusReply {
    configured: bool,
    label: Option<String>,
    is_available: bool,
    last_indexed_at: Option<f64>,
    event_count: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PickReply {
    label: String,
    item_count: usize,
    root_path: PathBuf,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScanReply {
    clusters: serde_json::Value,
    screenshot_count: usize,
    root_path: PathBuf,
    metadata_read_count: usize,
    event_count: usize,
    last_indexed_at: f64,
    /// Intrinsic displayed-pixel dimensions keyed by scan member id — the
    /// picker's layout input, projected from the same cache the events were
    /// clustered from. Ids whose headers never yielded geometry are absent
    /// rather than guessed.
    dimensions: BTreeMap<String, ScanDimensions>,
    /// Original byte lengths keyed by scan member id, for truthful copy
    /// sizing. Never a decoded or re-encoded measure.
    byte_sizes: BTreeMap<String, u64>,
}
#[derive(Debug, Serialize)]
pub(crate) struct ScanDimensions {
    width: u32,
    height: u32,
}
fn wire_clusters(events: &[EventCluster]) -> serde_json::Value {
    // Explicit conversion only at the bridge; portable index dates stay seconds.
    let mut value = serde_json::to_value(events).expect("validated core events");
    for event in value.as_array_mut().expect("event array") {
        for field in ["startDate", "endDate"] {
            event[field] = serde_json::json!(event[field].as_f64().unwrap() * 1000.0);
        }
        if let Some(days) = event.get_mut("subDays").and_then(|v| v.as_array_mut()) {
            for day in days {
                day["date"] = serde_json::json!(day["date"].as_f64().unwrap() * 1000.0);
            }
        }
    }
    value
}
fn scan_reply(index: &EventIndex, root: &Path, reads: usize) -> ScanReply {
    let mut dimensions = BTreeMap::new();
    let mut byte_sizes = BTreeMap::new();
    for (id, item) in &index.item_cache {
        if let (Some(width), Some(height)) = (item.width, item.height) {
            dimensions.insert(id.clone(), ScanDimensions { width, height });
        }
        if let Some(size) = item.byte_size {
            byte_sizes.insert(id.clone(), size);
        }
    }
    ScanReply {
        clusters: wire_clusters(&index.events),
        screenshot_count: index.screenshot_item_ids.len(),
        root_path: root.into(),
        metadata_read_count: reads,
        event_count: index.events.len(),
        last_indexed_at: index.source.last_indexed_at * 1000.0,
        dimensions,
        byte_sizes,
    }
}

fn declare_raw_dump_root(inner: &mut Inner, root: &Path) -> Result<PickReply, String> {
    // Selecting a folder declares it only; Camera Roll activation owns the scan.
    inner.replace_source(root)
}

#[tauri::command]
pub(crate) async fn pick_raw_dump_root(app: AppHandle) -> Result<Option<PickReply>, String> {
    let Some(picked) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let Some(root) = picked.as_path().map(Path::to_path_buf) else {
        return Ok(None);
    };
    let worker = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = worker.state::<EventState>();
        let mut inner = state.0.lock().map_err(|e| e.to_string())?;
        let reply = declare_raw_dump_root(&mut inner, &root)?;
        install_watcher(&mut inner, Arc::downgrade(&state.0), worker.clone());
        Ok(Some(reply))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn get_raw_dump_status(app: AppHandle) -> Result<StatusReply, String> {
    let state = app.state::<EventState>();
    let mut inner = state.0.lock().map_err(|e| e.to_string())?;
    let status = inner.status();
    if status.is_available && inner.watcher.is_none() {
        install_watcher(&mut inner, Arc::downgrade(&state.0), app.clone());
    }
    Ok(status)
}

#[tauri::command]
pub(crate) async fn scan_raw_dump_events(
    app: AppHandle,
    force: Option<bool>,
) -> Result<ScanReply, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let zone =
            iana_time_zone::get_timezone().map_err(|_| "Could not resolve OS capture timezone")?;
        let state = app.state::<EventState>();
        let ticket = state
            .0
            .lock()
            .map_err(|e| e.to_string())?
            .begin_scan(force.unwrap_or(false), zone)?;
        // No state lock is held while scanning or clustering. Clear/change wins
        // publication, including every cache write, by generation comparison.
        let (index, reads) = ticket.run()?;
        let result = state
            .0
            .lock()
            .map_err(|e| e.to_string())?
            .finish_scan(&ticket, index, reads);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn clear_raw_dump_root(app: AppHandle) -> Result<(), String> {
    app.state::<EventState>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .clear()
}

struct DumpWatcher {
    _watcher: RecommendedWatcher,
    cancelled: Arc<AtomicBool>,
}
impl Drop for DumpWatcher {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }
}
fn change_payload() -> serde_json::Value {
    serde_json::json!({})
}
fn install_watcher(inner: &mut Inner, state: Weak<Mutex<Inner>>, app: AppHandle) {
    inner.watcher = None;
    let Some(source) = &inner.source else { return };
    let generation = inner.generation;
    let Ok(watcher) = start_watcher(&source.root_path, move || {
        let Some(state) = state.upgrade() else { return };
        let Ok(inner) = state.lock() else { return };
        if inner.generation == generation && inner.source.is_some() {
            let _ = app.emit(CHANGED_EVENT, change_payload());
        }
    }) else {
        return;
    };
    inner.watcher = Some(watcher);
}
fn start_watcher(root: &Path, emit: impl Fn() + Send + 'static) -> Result<DumpWatcher, String> {
    let (tx, rx) = mpsc::sync_channel(1);
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if event.is_ok_and(|event| !matches!(event.kind, notify::EventKind::Access(_))) {
            let _ = tx.try_send(());
        }
    })
    .map_err(|e| e.to_string())?;
    watcher
        .watch(root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    let cancelled = Arc::new(AtomicBool::new(false));
    let stop = cancelled.clone();
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            loop {
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                match rx.recv_timeout(DEBOUNCE) {
                    Ok(()) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                }
            }
            if !stop.load(Ordering::SeqCst) {
                emit();
            }
        }
    });
    Ok(DumpWatcher {
        _watcher: watcher,
        cancelled,
    })
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AssetPurpose {
    Thumbnail,
    Viewer,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetReply {
    items: Vec<AssetItem>,
}
#[derive(Debug, Serialize)]
pub(crate) struct AssetItem {
    id: String,
    url: Option<String>,
    width: u32,
    height: u32,
    state: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CopyReply {
    root_path: String,
    copied: usize,
    failed: Vec<String>,
    renamed: HashMap<String, String>,
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 4096
        && !id.chars().any(|c| c.is_control())
        && (!cfg!(windows) || !id.contains(['\\', ':']))
        && !id.starts_with('/')
        && id
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
        && Path::new(id)
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|s| fs_scan::IMAGE_EXTENSIONS.contains(&s.to_ascii_lowercase().as_str()))
}
fn local(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use cap_std::fs::MetadataExt;
        if !fs_scan::windows_pixels_are_local(metadata.file_attributes()) {
            return false;
        }
    }
    #[cfg(unix)]
    {
        use cap_std::fs::MetadataExt;
        if metadata.len() > 0 && metadata.blocks() == 0 {
            return false;
        }
    }
    true
}
type BoundMember = (Dir, PathBuf, Vec<(PathBuf, FileIdentity)>);

// Traverse no-follow directory handles and return a pinned parent + leaf. The
// pathname identities let a later request reject an ancestor replacement even
// though the pinned handle still refers to the original directory.
fn bound_member(root: &Dir, root_path: &Path, id: &str) -> Result<BoundMember, String> {
    if !valid_id(id) {
        return Err("Invalid event asset id".into());
    }
    let root_identity =
        FileIdentity::from_handle(&root.dir_metadata().map_err(|_| "Raw dump is unavailable")?)?;
    let mut parent = root.try_clone().map_err(|_| "Raw dump is unavailable")?;
    let mut parent_path = root_path.to_path_buf();
    let mut ancestors = vec![(parent_path.clone(), root_identity)];
    let mut parts = id.split('/').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            return Ok((parent, PathBuf::from(part), ancestors));
        }
        parent = parent
            .open_dir_nofollow(part)
            .map_err(|_| "Event asset parent is unavailable")?;
        parent_path.push(part);
        let identity = FileIdentity::from_handle(
            &parent
                .dir_metadata()
                .map_err(|_| "Event asset parent is unavailable")?,
        )?;
        ancestors.push((parent_path.clone(), identity));
    }
    Err("Invalid event asset id".into())
}

fn member_chain_is_current(member: &VerifiedMember) -> bool {
    member
        .ancestors
        .iter()
        .all(|(path, expected)| root_path_identity(path).ok() == Some(*expected))
}

impl FileIdentity {
    #[cfg(unix)]
    fn from_handle(metadata: &Metadata) -> Result<Self, String> {
        Ok(Self {
            device: cap_std::fs::MetadataExt::dev(metadata),
            inode: cap_std::fs::MetadataExt::ino(metadata),
        })
    }

    #[cfg(windows)]
    fn from_handle(metadata: &Metadata) -> Result<Self, String> {
        use cap_fs_ext::MetadataExt;
        Ok(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }

    #[cfg(unix)]
    fn from_path(path: &Path) -> Result<Self, String> {
        let metadata = std::fs::symlink_metadata(path).map_err(|_| "Event asset is missing")?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Event asset is missing".into());
        }
        Ok(Self {
            device: std::os::unix::fs::MetadataExt::dev(&metadata),
            inode: std::os::unix::fs::MetadataExt::ino(&metadata),
        })
    }

    #[cfg(windows)]
    fn from_path(path: &Path) -> Result<Self, String> {
        let parent = path.parent().ok_or("Event asset is missing")?;
        let name = Path::new(path.file_name().ok_or("Event asset is missing")?);
        let parent = Dir::open_ambient_dir(parent, cap_std::ambient_authority())
            .map_err(|_| "Event asset parent is unavailable")?;
        let file = open_for_identity(&parent, name)?;
        let metadata = file.metadata().map_err(|_| "Event asset is missing")?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Event asset is missing".into());
        }
        Self::from_handle(&metadata)
    }

    #[cfg(windows)]
    fn from_member(parent: &Dir, name: &Path, metadata: &Metadata) -> Result<Self, String> {
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Event asset is missing".into());
        }
        let file = open_for_identity(parent, name)?;
        let metadata = file.metadata().map_err(|_| "Event asset is missing")?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Event asset is missing".into());
        }
        Self::from_handle(&metadata)
    }

    #[cfg(unix)]
    fn from_member(parent: &Dir, name: &Path, metadata: &Metadata) -> Result<Self, String> {
        let _ = parent;
        let _ = name;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Event asset is missing".into());
        }
        Self::from_handle(metadata)
    }
}

#[cfg(windows)]
fn open_for_identity(parent: &Dir, name: &Path) -> Result<cap_std::fs::File, String> {
    use cap_fs_ext::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OPEN_NO_RECALL, FILE_READ_ATTRIBUTES};
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    options
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_NO_RECALL);
    parent
        .open_with(name, &options)
        .map_err(|_| "Event asset is unavailable".into())
}

fn open_verified_file(member: &VerifiedMember) -> Result<cap_std::fs::File, String> {
    if !member_chain_is_current(member) {
        return Err("Event asset directory changed since it was verified".into());
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let file = member
        .parent
        .open_with(&member.name, &options)
        .map_err(|_| "Event asset is unavailable".to_string())?;
    if !member_chain_is_current(member) {
        return Err("Event asset directory changed since it was verified".into());
    }
    let metadata = file.metadata().map_err(|_| "Event asset is unavailable")?;
    if !local(&metadata) || FileIdentity::from_handle(&metadata)? != member.identity {
        return Err("Event asset changed since it was verified".into());
    }
    Ok(file)
}

fn prepare_asset(root: &Dir, root_path: &Path, id: String) -> (AssetItem, Option<VerifiedMember>) {
    let mut item = AssetItem {
        id: id.clone(),
        url: None,
        width: 0,
        height: 0,
        state: "missing",
    };
    let Some((parent, name, ancestors)) = bound_member(root, root_path, &id).ok() else {
        return (item, None);
    };
    let Ok(meta) = parent.symlink_metadata(&name) else {
        return (item, None);
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return (item, None);
    }
    if !local(&meta) {
        item.state = "cloudOnly";
        return (item, None);
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let Ok(mut file) = parent.open_with(&name, &options) else {
        item.state = "failed";
        return (item, None);
    };
    let Ok(meta) = file.metadata() else {
        item.state = "failed";
        return (item, None);
    };
    if !local(&meta) {
        item.state = "cloudOnly";
        return (item, None);
    }
    let Ok(bytes) = read_header_prefix(&mut file) else {
        item.state = "failed";
        return (item, None);
    };
    let Some((width, height)) = header_dimensions(&bytes) else {
        item.state = "failed";
        return (item, None);
    };
    let Ok(identity) = FileIdentity::from_handle(&meta) else {
        item.state = "failed";
        return (item, None);
    };
    item.width = width;
    item.height = height;
    item.state = "ready";
    (
        item,
        Some(VerifiedMember {
            parent: Arc::new(parent),
            name,
            identity,
            mime: image_mime(&id),
            ancestors,
        }),
    )
}

fn image_mime(id: &str) -> &'static str {
    match Path::new(id)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("heic" | "heif") => "image/heic",
        Some("avif") => "image/avif",
        _ => "application/octet-stream",
    }
}

fn lease_asset(
    generation: u64,
    root_identity: FileIdentity,
    member: VerifiedMember,
    leases: &mut AssetLeases,
) -> String {
    let token = uuid::Uuid::new_v4().simple().to_string();
    leases.insert(
        token.clone(),
        VerifiedAsset {
            generation,
            root_identity,
            member,
        },
    );
    #[cfg(windows)]
    let url = format!("http://{EVENT_SCHEME}.localhost/{token}");
    #[cfg(not(windows))]
    let url = format!("{EVENT_SCHEME}://localhost/{token}");
    url
}

fn request_token(raw: &str) -> Option<&str> {
    let unix = format!("{EVENT_SCHEME}://localhost/");
    let windows = format!("http://{EVENT_SCHEME}.localhost/");
    let token = raw
        .strip_prefix(&unix)
        .or_else(|| raw.strip_prefix(&windows))?;
    (token.len() == 32 && token.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(token)
}

fn lease_is_current(inner: &Inner, asset: &VerifiedAsset) -> bool {
    inner.generation == asset.generation
        && member_chain_is_current(&asset.member)
        && inner.source.as_ref().is_some_and(|source| {
            source.root_identity == Some(asset.root_identity)
                && root_path_identity(&source.root_path).ok() == Some(asset.root_identity)
        })
}

fn byte_range(value: Option<&str>, length: u64) -> Result<Option<(u64, u64)>, String> {
    let Some(value) = value else { return Ok(None) };
    let Some(value) = value.strip_prefix("bytes=") else {
        return Err("Unsupported range unit".into());
    };
    if value.contains(',') {
        return Err("Multiple ranges are not supported".into());
    }
    let (start, end) = value.split_once('-').ok_or("Invalid byte range")?;
    let (start, end) = if start.is_empty() {
        let suffix: u64 = end.parse().map_err(|_| "Invalid byte range")?;
        if suffix == 0 || length == 0 {
            return Err("Unsatisfiable byte range".into());
        }
        (length.saturating_sub(suffix), length - 1)
    } else {
        let start: u64 = start.parse().map_err(|_| "Invalid byte range")?;
        let end = if end.is_empty() {
            length.saturating_sub(1)
        } else {
            end.parse::<u64>().map_err(|_| "Invalid byte range")?
        };
        (start, end.min(length.saturating_sub(1)))
    };
    if length == 0 || start > end || start >= length {
        return Err("Unsatisfiable byte range".into());
    }
    Ok(Some((start, end)))
}

fn asset_error(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "private, no-store")
        .body(Vec::new())
        .expect("valid empty response")
}

fn asset_response(asset: &VerifiedAsset, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request_token(request.uri().to_string().as_str()).is_none() {
        return asset_error(StatusCode::NOT_FOUND);
    }
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header(header::ALLOW, "GET, HEAD")
            .header(header::CACHE_CONTROL, "private, no-store")
            .body(Vec::new())
            .expect("valid method response");
    }
    let mut file = match open_verified_file(&asset.member) {
        Ok(file) => file,
        Err(_) => return asset_error(StatusCode::NOT_FOUND),
    };
    let length = match file.metadata().map(|metadata| metadata.len()) {
        Ok(length) if length > 0 => length,
        _ => return asset_error(StatusCode::NOT_FOUND),
    };
    let range = match request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(|value| byte_range(Some(value), length))
    {
        None | Some(Ok(None)) => None,
        Some(Ok(Some(range))) => Some(range),
        Some(Err(_)) => {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{length}"))
                .header(header::CACHE_CONTROL, "private, no-store")
                .body(Vec::new())
                .expect("valid range response");
        }
    };
    let (start, end, status) = range.map_or(
        (0, length.saturating_sub(1), StatusCode::OK),
        |(start, end)| (start, end, StatusCode::PARTIAL_CONTENT),
    );
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, asset.member.mime)
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, (end - start + 1).to_string());
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{length}"),
        );
    }
    if request.method() == Method::HEAD {
        return builder.body(Vec::new()).expect("valid head response");
    }
    if file.seek(SeekFrom::Start(start)).is_err() {
        return asset_error(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let mut bytes = Vec::new();
    if file.take(end - start + 1).read_to_end(&mut bytes).is_err() {
        return asset_error(StatusCode::INTERNAL_SERVER_ERROR);
    }
    if !member_chain_is_current(&asset.member) {
        return asset_error(StatusCode::NOT_FOUND);
    }
    builder.body(bytes).expect("valid asset response")
}

fn respond_event_asset(
    state: &Arc<Mutex<Inner>>,
    request: &Request<Vec<u8>>,
    respond: impl FnOnce(Response<Vec<u8>>),
) {
    // Keep clear/change serialized through the response handoff, but not
    // through the read itself: asset bytes can be large, and holding the
    // state lock across them would freeze every other Camera Roll command.
    // The lease is re-validated at handoff, so bytes are never returned for
    // a source that has already been forgotten.
    let uri = request.uri().to_string();
    let token = request_token(&uri).unwrap_or_default();
    let asset = {
        let Ok(inner) = state.lock() else {
            respond(asset_error(StatusCode::NOT_FOUND));
            return;
        };
        inner
            .assets
            .get(token)
            .filter(|asset| lease_is_current(&inner, asset))
            .cloned()
    };
    let Some(asset) = asset else {
        respond(asset_error(StatusCode::NOT_FOUND));
        return;
    };
    let response = asset_response(&asset, request);
    // The lock is re-acquired for the handoff itself: clear/change stay
    // serialized behind the response callback, but never behind the read.
    match state.lock() {
        Ok(inner) => {
            let current = inner
                .assets
                .get(token)
                .filter(|lease| lease_is_current(&inner, lease))
                .is_some_and(|lease| lease.generation == asset.generation);
            respond(if current {
                response
            } else {
                asset_error(StatusCode::NOT_FOUND)
            });
        }
        Err(_) => respond(asset_error(StatusCode::NOT_FOUND)),
    }
}

pub(crate) fn serve_event_asset<R: Runtime>(
    context: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if request_token(request.uri().to_string().as_str()).is_none() {
        responder.respond(asset_error(StatusCode::NOT_FOUND));
        return;
    }
    let app = context.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<EventState>();
        respond_event_asset(&state.0, &request, |response| responder.respond(response));
    });
}

struct VerifiedReveal<'a> {
    root: &'a Dir,
    source: &'a Declaration,
    id: &'a str,
    member: &'a VerifiedMember,
}

impl VerifiedReveal<'_> {
    fn path_at_handoff(&self) -> Result<PathBuf, String> {
        if !member_chain_is_current(self.member) {
            return Err("Event asset directory changed since it was verified".into());
        }
        let expected = self
            .source
            .root_identity
            .ok_or("Raw dump grant must be selected again")?;
        if FileIdentity::from_handle(
            &self
                .root
                .dir_metadata()
                .map_err(|_| "Raw dump is unavailable")?,
        )? != expected
            || root_path_identity(&self.source.root_path)? != expected
        {
            return Err("Raw dump changed since it was selected".into());
        }
        let (parent, name, _) = bound_member(self.root, &self.source.root_path, self.id)?;
        let metadata = parent
            .symlink_metadata(&name)
            .map_err(|_| "Event asset is missing")?;
        if FileIdentity::from_member(&parent, &name, &metadata)? != self.member.identity {
            return Err("Event asset changed since it was verified".into());
        }
        let canonical_root =
            std::fs::canonicalize(&self.source.root_path).map_err(|_| "Raw dump is unavailable")?;
        let candidate = canonical_root.join(self.id);
        if FileIdentity::from_path(&candidate)? != self.member.identity
            || std::fs::canonicalize(&candidate).ok().as_ref() != Some(&candidate)
        {
            return Err("Event asset changed since it was verified".into());
        }
        Ok(candidate)
    }
}

fn reveal_verified_member(
    root: &Dir,
    source: &Declaration,
    id: &str,
    reveal: impl FnOnce(VerifiedReveal<'_>) -> Result<(), String>,
) -> Result<(), String> {
    let (parent, name, ancestors) = bound_member(root, &source.root_path, id)?;
    let metadata = parent
        .symlink_metadata(&name)
        .map_err(|_| "Event asset is missing")?;
    let identity = FileIdentity::from_member(&parent, &name, &metadata)?;
    let member = VerifiedMember {
        parent: Arc::new(parent),
        name,
        identity,
        mime: image_mime(id),
        ancestors,
    };
    reveal(VerifiedReveal {
        root,
        source,
        id,
        member: &member,
    })
}
fn validate_batch(
    ids: &[String],
    max_pixel_size: Option<u32>,
    allow_network: Option<bool>,
) -> Result<(), String> {
    if ids.is_empty() || ids.len() > 64 {
        return Err("Event asset batch must contain 1 to 64 ids".into());
    }
    if ids.iter().any(|id| !valid_id(id)) {
        return Err("Invalid event asset id".into());
    }
    let unique: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
    if unique.len() != ids.len() {
        return Err("Duplicate event asset id".into());
    }
    if max_pixel_size.is_some_and(|size| size == 0 || size > 8192) {
        return Err("maxPixelSize must be an integer from 1 to 8192".into());
    }
    if allow_network.unwrap_or(false) {
        return Err("Desktop event assets never download".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn get_event_asset_image(
    app: AppHandle,
    ids: Vec<String>,
    purpose: AssetPurpose,
    max_pixel_size: Option<u32>,
    allow_network: Option<bool>,
) -> Result<AssetReply, String> {
    validate_batch(&ids, max_pixel_size, allow_network)?;
    // Purpose and size are presentation hints only; originals stay byte-exact.
    let _ = purpose;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<EventState>();
        let (generation, source, root, indexed) = {
            let inner = state.0.lock().map_err(|e| e.to_string())?;
            let source = inner.source.clone().ok_or("No raw dump configured")?;
            let index = inner.index.as_ref().ok_or("Camera Roll has not been indexed")?;
            let indexed: std::collections::HashSet<String> = ids.iter().filter(|id| index.item_cache.contains_key(*id)).cloned().collect();
            let root = open_source_root(&source)?;
            (inner.generation, source, root, indexed)
        };
        let root_identity = source
            .root_identity
            .ok_or("Raw dump grant must be selected again")?;
        let prepared = ids
            .into_iter()
            // An id the scan does not know is a missing photograph, not a
            // failed batch — and never a disk read: the index is the boundary
            // of what this shell vouches for.
            .map(|id| match indexed.contains(&id) {
                true => prepare_asset(&root, &source.root_path, id),
                false => (AssetItem { id, url: None, width: 0, height: 0, state: "missing" }, None),
            })
            .collect::<Vec<_>>();
        let mut items = Vec::with_capacity(prepared.len());
        let mut inner = state.0.lock().map_err(|e| e.to_string())?;
        if inner.generation != generation
            || root_path_identity(&source.root_path).ok() != Some(root_identity)
        {
            return Err("Raw dump changed during asset read".into());
        }
        for (mut item, member) in prepared {
            if let Some(member) = member {
                if !member_chain_is_current(&member) {
                    return Err("Raw dump changed during asset read".into());
                }
                item.url = Some(lease_asset(
                    generation,
                    root_identity,
                    member,
                    &mut inner.assets,
                ));
            }
            items.push(item);
        }
        Ok(AssetReply { items })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn collision_safe_copy_name(name: &str, taken: &std::collections::HashSet<String>) -> String {
    let dot = name.rfind('.').filter(|dot| *dot > 0);
    let (stem, extension) = dot.map_or((name, ""), |dot| (&name[..dot], &name[dot..]));
    if !taken.contains(&name.to_lowercase()) {
        return name.to_owned();
    }
    for suffix in 2.. {
        let candidate = format!("{stem}-{suffix}{extension}");
        if !taken.contains(&candidate.to_lowercase()) {
            return candidate;
        }
    }
    unreachable!()
}

fn path_within(path: &Path, root: &Path) -> bool {
    path == root || path.starts_with(root)
}

fn approved_destination_parent(paths: &StorePaths, named: &str) -> Result<PathBuf, String> {
    if named.is_empty() || named.len() > 4096 || named.chars().any(|c| c.is_control()) {
        return Err("copy_event_assets needs parentPath".into());
    }
    let named_path = PathBuf::from(named);
    let approved = private_store::roots_at(paths)?
        .iter()
        .any(|root| same_path(Path::new(root), &named_path));
    if !approved {
        return Err("the destination folder is not a granted library folder".into());
    }
    let parent = std::fs::canonicalize(&named_path)
        .map_err(|_| "the destination folder is unavailable".to_string())?;
    if !parent.is_dir() {
        return Err("the destination folder is unavailable".into());
    }
    Ok(parent)
}

fn valid_copy_folder_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 255 || name.chars().any(|c| c.is_control()) {
        return false;
    }
    // Exactly one normal component: separators, `.`/`..`, and Windows
    // prefixes — including drive-relative spellings like `C:gallery` —
    // all fail this by construction rather than by enumeration.
    let mut components = std::path::Path::new(name).components();
    matches!(components.next(), Some(std::path::Component::Normal(_))) && components.next().is_none()
}

fn create_gallery_folder(parent: &Path, folder_name: &str) -> Result<(PathBuf, String), String> {
    let mut taken = std::collections::HashSet::new();
    if let Ok(entries) = std::fs::read_dir(parent) {
        for entry in entries.flatten() {
            taken.insert(entry.file_name().to_string_lossy().to_lowercase());
        }
    }
    let first = collision_safe_copy_name(folder_name, &taken);
    for suffix in 0..10_000u32 {
        let name = if suffix == 0 {
            first.clone()
        } else {
            collision_safe_copy_name(&format!("{folder_name}-{suffix}"), &taken)
        };
        let candidate = parent.join(&name);
        match std::fs::create_dir(&candidate) {
            Ok(()) => return Ok((candidate, name)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                taken.insert(name.to_lowercase());
                continue;
            }
            Err(_) => return Err("the gallery folder could not be created".into()),
        }
    }
    Err("the gallery folder could not be created".into())
}

/// Copy picked originals byte-exact into a fresh gallery folder. The source
/// half never leaves the capability path: `open_verified_file` revalidates
/// the pinned chain and identity before bytes move. The destination half is
/// an explicitly picker-granted library parent, never a renderer-invented
/// path. Streaming copies bytes verbatim — no decode, no re-encode, no
/// metadata rewrite — and the byte count is verified after each copy.
fn copy_verified_assets(
    root: &Dir,
    root_path: &Path,
    ids: &[String],
    destination_parent: &Path,
    folder_name: &str,
) -> Result<CopyReply, String> {
    let (gallery_root, _) = create_gallery_folder(destination_parent, folder_name)?;
    let mut copied = 0usize;
    let mut failed = Vec::new();
    let mut renamed = HashMap::new();
    let mut taken_names = std::collections::HashSet::new();

    for id in ids {
        let outcome = (|| -> Result<(u64, String), String> {
            let (parent, name, ancestors) = bound_member(root, root_path, id)?;
            let metadata = parent
                .symlink_metadata(&name)
                .map_err(|_| "Event asset is missing".to_string())?;
            if metadata.file_type().is_symlink() || !metadata.is_file() || !local(&metadata) {
                return Err("Event asset is unavailable".into());
            }
            let identity = FileIdentity::from_member(&parent, &name, &metadata)?;
            let member = VerifiedMember {
                parent: Arc::new(parent),
                name,
                identity,
                mime: image_mime(id),
                ancestors,
            };
            let mut source = open_verified_file(&member)?;
            let expected = source
                .metadata()
                .map_err(|_| "Event asset is unavailable".to_string())?
                .len();
            let leaf = Path::new(id)
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("Invalid event asset id")?;
            let landing = collision_safe_copy_name(leaf, &taken_names);
            taken_names.insert(landing.to_lowercase());
            let destination = gallery_root.join(&landing);
            let mut output = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&destination)
                .map_err(|_| "Event asset could not be copied".to_string())?;
            let outcome = (|output: &mut std::fs::File| {
                let written = std::io::copy(&mut source, output)
                    .map_err(|_| "Event asset could not be copied".to_string())?;
                output
                    .sync_all()
                    .map_err(|_| "Event asset could not be copied".to_string())?;
                Ok(written)
            })(&mut output);
            drop(output);
            let written = match outcome {
                Ok(written) => written,
                Err(error) => {
                    // A partial write is not a photograph: the exclusively
                    // created destination leaves with the failure.
                    let _ = std::fs::remove_file(&destination);
                    return Err(error);
                }
            };
            if written != expected || !member_chain_is_current(&member) {
                let _ = std::fs::remove_file(&destination);
                return Err("Event asset changed during copy".into());
            }
            Ok((expected, landing))
        })();
        match outcome {
            Ok((_, landing)) => {
                copied += 1;
                // Every landed name is reported, not only the collision-
                // suffixed ones: the record maps each source id back to the
                // file that now holds it, and the shared contract (and both
                // mobile shells) already answer the whole map.
                renamed.insert(id.clone(), landing);
            }
            Err(_) => failed.push(id.clone()),
        }
    }
    if copied == 0 {
        let _ = std::fs::remove_dir(&gallery_root);
    }
    Ok(CopyReply {
        root_path: gallery_root.to_string_lossy().to_string(),
        copied,
        failed,
        renamed,
    })
}

#[tauri::command]
pub(crate) async fn copy_event_assets(
    app: AppHandle,
    ids: Vec<String>,
    parent_path: String,
    folder_name: String,
) -> Result<CopyReply, String> {
    if ids.is_empty() || ids.len() > 5000 {
        return Err("copy_event_assets needs 1 to 5000 unique valid ids".into());
    }
    if ids.iter().any(|id| !valid_id(id)) {
        return Err("Invalid event asset id".into());
    }
    let unique: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
    if unique.len() != ids.len() {
        return Err("copy_event_assets needs 1 to 5000 unique valid ids".into());
    }
    if !valid_copy_folder_name(&folder_name) {
        return Err("copy_event_assets needs a plain folderName".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<EventState>();
        let (generation, source, root) = {
            let inner = state.0.lock().map_err(|e| e.to_string())?;
            let source = inner.source.clone().ok_or("No raw dump configured")?;
            let index = inner.index.as_ref().ok_or("Camera Roll has not been indexed")?;
            if ids.iter().any(|id| !index.item_cache.contains_key(id)) {
                return Err("copy_event_assets id is outside the scan index".into());
            }
            let root = open_source_root(&source)?;
            (inner.generation, source, root)
        };
        let parent = approved_destination_parent(&state.0.lock().map_err(|e| e.to_string())?.paths, &parent_path)?;
        let dump_root = std::fs::canonicalize(&source.root_path)
            .map_err(|_| "Raw dump is unavailable".to_string())?;
        // Extraction must leave the haystack byte-for-byte untouched. A
        // destination inside the dump would make the copy itself a source
        // mutation and contaminate the next scan.
        if path_within(&parent, &dump_root) {
            return Err("the destination folder cannot be inside the Camera Roll".into());
        }
        let reply = copy_verified_assets(&root, &source.root_path, &ids, &parent, &folder_name)?;
        let inner = state.0.lock().map_err(|e| e.to_string())?;
        if inner.generation != generation
            || source.root_identity.is_none()
            || root_path_identity(&source.root_path).ok() != source.root_identity
        {
            // The copy cannot be trusted against an index that moved: the
            // folder this call created leaves with the failure, and the
            // error text is unchanged.
            let _ = std::fs::remove_dir_all(&reply.root_path);
            return Err("Raw dump changed during asset copy".into());
        }
        Ok(reply)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn reveal_event_asset(app: AppHandle, id: String) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("Invalid event asset id".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<EventState>();
        // Hold the generation lock through launching reveal: clear cannot hand
        // an old source to the OS after it has answered success.
        let inner = state.0.lock().map_err(|e| e.to_string())?;
        let source = inner.source.clone().ok_or("No raw dump configured")?;
        let root = open_source_root(&source)?;
        reveal_verified_member(&root, &source, &id, |target| {
            let path = target.path_at_handoff()?;
            // Public desktop reveal APIs accept pathnames, not directory handles.
            // Revalidate the pinned member at this final boundary; a swap after
            // the OS accepts the path remains an OS handoff limitation.
            tauri_plugin_opener::OpenerExt::opener(&app)
                .reveal_item_in_dir(path)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn read_header_prefix(reader: impl Read) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(HEADER_LIMIT).read_to_end(&mut bytes)?;
    Ok(bytes)
}

// Header parsing lives here instead of introducing a bitmap/image framework.
// Container extents are the core's parsing — one implementation across scan
// ingestion and lease serving — while EXIF orientation is read here because
// the lease path has no other reason to parse metadata. No compressed pixels
// decode.
fn header_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let exif = exif::Reader::new()
        .read_from_container(&mut std::io::Cursor::new(bytes))
        .ok();
    let field = |tag| {
        exif.as_ref()?
            .get_field(tag, exif::In::PRIMARY)?
            .value
            .get_uint(0)
    };
    let container = manorama_events::dims::container_dimensions(bytes);
    let dimensions = container.or_else(|| {
        let width = field(exif::Tag::PixelXDimension)?;
        let height = field(exif::Tag::PixelYDimension)?;
        (width > 0 && height > 0).then_some((width, height))
    })?;
    let (width, height) =
        manorama_events::dims::displayed_dimensions(dimensions, field(exif::Tag::Orientation));
    (width <= 65535 && height <= 65535).then_some((width, height))
}

#[cfg(test)]
#[path = "event_clustering_tests.rs"]
mod tests;
