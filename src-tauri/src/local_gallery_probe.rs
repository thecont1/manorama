//! Metadata-only ownership proof for one committed local gallery folder.
//!
//! The renderer supplies a catalogue root only as a lookup key; the command
//! wrapper separately proves that exact root was picker-approved. This module
//! then pins the directory through cap-std and answers device/inode identity
//! alone — never bytes, paths beyond the approved root, bookmarks or handles.
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, Metadata, OpenOptions};
use manorama_events::fs_scan;
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[cfg(any(windows, target_os = "android", target_os = "linux"))]
use cap_std::fs::OpenOptionsExt;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct FileIdentity {
    device: u64,
    inode: u64,
}

#[derive(Serialize)]
pub(crate) struct ProbeIdentity {
    device: String,
    inode: String,
}

impl ProbeIdentity {
    fn new(identity: FileIdentity) -> Self {
        Self {
            device: identity.device.to_string(),
            inode: identity.inode.to_string(),
        }
    }
}

#[derive(Serialize)]
pub(crate) struct ProbeItem {
    id: String,
    device: String,
    inode: String,
}

#[derive(Serialize)]
pub(crate) struct ProbeReply {
    root: ProbeIdentity,
    items: Vec<ProbeItem>,
}

#[cfg(windows)]
fn windows_recall_attributes(attributes: u32) -> bool {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS, FILE_ATTRIBUTE_RECALL_ON_OPEN,
    };
    attributes
        & (FILE_ATTRIBUTE_OFFLINE
            | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
            | FILE_ATTRIBUTE_RECALL_ON_OPEN)
        != 0
}

fn identity_from_handle(metadata: &Metadata) -> Result<FileIdentity, String> {
    #[cfg(unix)]
    {
        use cap_std::fs::MetadataExt;
        Ok(FileIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }
    #[cfg(windows)]
    {
        use cap_fs_ext::MetadataExt;
        Ok(FileIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }
}

/// Open the approved root without following its final component. The
/// resulting handle is both the capability every member lookup is pinned to
/// and, on Windows, the only stable source of volume/index identity: the
/// path-metadata variants of those fields are still unstable in std, while
/// cap-std metadata is built from the open handle.
fn open_root_dir(path: &Path) -> Result<Dir, String> {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_NO_RECALL, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        options
            .access_mode(FILE_READ_ATTRIBUTES)
            // Directories may not be opened with FILE_SHARE_DELETE here: the
            // handle must keep the approved root from being renamed away
            // while membership beneath it is being proved.
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(
                FILE_FLAG_BACKUP_SEMANTICS
                    | FILE_FLAG_OPEN_NO_RECALL
                    | FILE_FLAG_OPEN_REPARSE_POINT,
            );
    }
    let file = options
        .open(path)
        .map_err(|_| "Local gallery is unavailable")?;
    let metadata = file
        .metadata()
        .map_err(|_| "Local gallery is unavailable")?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("Local gallery is unavailable".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || windows_recall_attributes(metadata.file_attributes())
        {
            return Err("Local gallery is unavailable".into());
        }
    }
    Ok(Dir::from_std_file(file))
}

fn identity_from_root_path(path: &Path) -> Result<FileIdentity, String> {
    let root = open_root_dir(path)?;
    identity_from_handle(
        &root
            .dir_metadata()
            .map_err(|_| "Local gallery is unavailable")?,
    )
}

fn valid_member_name(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 1024
        && !id.chars().any(|c| c.is_control() || c == '\u{7f}')
        && !id.starts_with('.')
        && !id.contains('/')
        && !id.contains('\\')
        && (!cfg!(windows) || !id.contains(':'))
        && Path::new(id)
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|extension| {
                fs_scan::IMAGE_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str())
            })
}

fn open_member_for_identity(parent: &Dir, name: &Path) -> Result<cap_std::fs::File, String> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(any(target_os = "android", target_os = "linux"))]
    {
        // O_PATH is the Linux metadata-only counterpart of O_EVTONLY and
        // FILE_READ_ATTRIBUTES: fstat works on the descriptor, but opening it
        // does not open the data stream and therefore cannot ask a cloud
        // filesystem to materialize a placeholder. Apple Unixes have no
        // O_PATH; they are served by the Swift shell rather than this crate.
        options.custom_flags(libc::O_PATH);
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_NO_RECALL, FILE_READ_ATTRIBUTES,
        };
        options
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_OPEN_NO_RECALL);
    }
    parent
        .open_with(name, &options)
        .map_err(|_| "Local gallery item is unavailable".into())
}

/// Prove the committed membership beneath `root_path`. `item_ids` must be
/// flat scanner filenames in the record's persisted order. The returned
/// order is exactly that order; malformed ids, duplicates, a symlink, a
/// missing member or a replaced root are all errors rather than partial
/// evidence.
pub(crate) fn probe_path(root_path: &Path, item_ids: &[String]) -> Result<ProbeReply, String> {
    if item_ids.len() > 1000 {
        return Err("Invalid local gallery proof request".into());
    }
    let mut seen = HashSet::new();
    for id in item_ids {
        if !valid_member_name(id) || !seen.insert(id.as_str()) {
            return Err("Invalid local gallery proof request".into());
        }
    }

    let first = identity_from_root_path(root_path)?;
    let root = open_root_dir(root_path)?;
    let opened = identity_from_handle(
        &root
            .dir_metadata()
            .map_err(|_| "Local gallery is unavailable")?,
    )?;
    if opened != first || identity_from_root_path(root_path)? != opened {
        return Err("Local gallery changed while it was being proved".into());
    }

    let mut items = Vec::with_capacity(item_ids.len());
    for id in item_ids {
        let name = PathBuf::from(id);
        let file = open_member_for_identity(&root, &name)?;
        let metadata = file
            .metadata()
            .map_err(|_| "Local gallery item is unavailable")?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Local gallery item is unavailable".into());
        }
        #[cfg(windows)]
        {
            use cap_std::fs::MetadataExt;
            if windows_recall_attributes(metadata.file_attributes()) {
                return Err("Local gallery item is unavailable".into());
            }
        }
        #[cfg(unix)]
        {
            use cap_std::fs::MetadataExt;
            // The same conservative local-bytes test the dump scanner uses:
            // a nonzero logical size with no allocated blocks is a dataless
            // placeholder or a sparse file, neither of which may be attested
            // as durable offline media by identity alone.
            if metadata.len() > 0 && metadata.blocks() == 0 {
                return Err("Local gallery item is unavailable".into());
            }
        }
        let identity = identity_from_handle(&metadata)?;
        items.push(ProbeItem {
            id: id.clone(),
            device: identity.device.to_string(),
            inode: identity.inode.to_string(),
        });
    }

    let final_identity = identity_from_handle(
        &root
            .dir_metadata()
            .map_err(|_| "Local gallery is unavailable")?,
    )?;
    if final_identity != opened || identity_from_root_path(root_path)? != opened {
        return Err("Local gallery changed while it was being proved".into());
    }

    Ok(ProbeReply {
        root: ProbeIdentity::new(opened),
        items,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, name: &str, bytes: &[u8]) {
        std::fs::write(root.join(name), bytes).unwrap();
    }

    #[test]
    fn proves_root_and_items_in_committed_order() {
        let temp = tempfile::tempdir().unwrap();
        write(temp.path(), "zeta.jpg", b"zeta");
        write(temp.path(), "alpha.png", b"alpha");
        let reply = probe_path(
            temp.path(),
            &["zeta.jpg".to_string(), "alpha.png".to_string()],
        )
        .unwrap();
        assert_eq!(
            reply
                .items
                .iter()
                .map(|item| item.id.as_str())
                .collect::<Vec<_>>(),
            vec!["zeta.jpg", "alpha.png"]
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let root_metadata = std::fs::metadata(temp.path()).unwrap();
            assert_eq!(reply.root.device, root_metadata.dev().to_string());
            assert_eq!(reply.root.inode, root_metadata.ino().to_string());
            let item_metadata = std::fs::metadata(temp.path().join("zeta.jpg")).unwrap();
            assert_eq!(reply.items[0].device, item_metadata.dev().to_string());
            assert_eq!(reply.items[0].inode, item_metadata.ino().to_string());
        }
    }

    #[test]
    fn rejects_duplicate_missing_nested_and_non_image_members_before_opening() {
        let temp = tempfile::tempdir().unwrap();
        write(temp.path(), "photo.jpg", b"photo");
        for ids in [
            vec!["photo.jpg".to_string(), "photo.jpg".to_string()],
            vec!["missing.jpg".to_string()],
            vec!["nested/photo.jpg".to_string()],
            vec!["notes.txt".to_string()],
            vec![".photo.jpg".to_string()],
        ] {
            assert!(probe_path(temp.path(), &ids).is_err(), "{ids:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_a_nonzero_member_with_no_allocated_blocks() {
        use std::os::unix::fs::MetadataExt;

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("sparse.jpg");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(4096).unwrap();
        drop(file);
        // Allocation is filesystem-specific. Where a sparse length does not
        // allocate blocks, the conservative dataless/sparse guard must refuse
        // it; where the filesystem preallocates, there is no unallocated
        // fixture to exercise.
        if std::fs::metadata(&path).unwrap().blocks() == 0 {
            assert!(probe_path(temp.path(), &["sparse.jpg".to_string()]).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_members_and_roots() {
        let temp = tempfile::tempdir().unwrap();
        write(temp.path(), "photo.jpg", b"photo");
        std::os::unix::fs::symlink(temp.path().join("photo.jpg"), temp.path().join("link.jpg"))
            .unwrap();
        assert!(probe_path(temp.path(), &["link.jpg".to_string()]).is_err());

        let outside = tempfile::tempdir().unwrap();
        write(outside.path(), "photo.jpg", b"photo");
        let link_parent = tempfile::tempdir().unwrap();
        let link_root = link_parent.path().join("root-link");
        std::os::unix::fs::symlink(outside.path(), &link_root).unwrap();
        assert!(probe_path(&link_root, &["photo.jpg".to_string()]).is_err());
    }
}
