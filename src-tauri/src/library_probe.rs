//! A fresh-handle smoke test. This cannot certify persistence after reboot.
#[cfg(windows)]
pub(super) const BACKEND: &str = "windows-native";
#[cfg(target_os = "linux")]
pub(super) const BACKEND: &str = "sync-secret-service";

#[cfg(windows)]
pub(super) fn backend_ready() -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn backend_ready() -> Result<(), String> {
    use dbus_secret_service::{EncryptionType, Error, SecretService};
    fn check() -> Result<(), Error> {
        let service = SecretService::connect(EncryptionType::Dh)?;
        let default = service.get_default_collection()?;
        if default.is_locked()? || default.path.ends_with("/session") {
            return Err(Error::Unavailable);
        }
        match service.get_collection_by_alias("session") {
            Ok(session) if default.path == session.path => Err(Error::Unavailable),
            Ok(_) | Err(Error::NoResult) => Ok(()),
            Err(e) => Err(e),
        }
    }
    check().map_err(|_| "Secure storage unavailable".to_string())
}

fn probe(
    nonce: &[u8; 32],
    write: impl FnOnce(&[u8]) -> Result<(), ()>,
    mut read: impl FnMut() -> Result<Option<Vec<u8>>, ()>,
    delete: impl FnOnce() -> Result<(), ()>,
) -> bool {
    // Even a failed write can have reached the service.
    let matched = write(nonce).is_ok() && matches!(read(), Ok(Some(bytes)) if bytes == nonce);
    let deleted = delete().is_ok();
    let absent = matches!(read(), Ok(None));
    matched && deleted && absent
}

fn selftest() -> Result<bool, ()> {
    backend_ready().map_err(|_| ())?;
    let mut nonce = [0; 32];
    getrandom::fill(&mut nonce).map_err(|_| ())?;
    let name = format!("probe-{}", uuid::Uuid::new_v4());
    let entry = || keyring::Entry::new("manorama.library-lock.v1", &name).map_err(|_| ());
    Ok(probe(
        &nonce,
        |bytes| entry()?.set_secret(bytes).map_err(|_| ()),
        || match entry()?.get_secret() {
            Ok(bytes) => Ok(Some(bytes)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(()),
        },
        || entry()?.delete_credential().map_err(|_| ()),
    ))
}

// No renderer access to the protected values, even for a partial install.
#[tauri::command]
pub async fn library_lock_inventory() -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(|| {
        backend_ready()?;
        let read = |slot: &str| -> Result<Option<Vec<u8>>, String> {
            let entry = keyring::Entry::new("manorama.library-lock.v1", slot)
                .map_err(|_| "Secure storage unavailable")?;
            match entry.get_secret() {
                Ok(value) => Ok(Some(value)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(_) => Err("Secure storage unavailable".into()),
            }
        };
        Ok(
            match (read("device-mac")?, read("active")?, read("pending")?) {
                (None, None, None) => "absent",
                // A minted key with neither a record pointer nor a pending
                // transaction is the remnant of an enrollment that failed
                // before its intent write — a state enrollment itself
                // accepts, distinguished here from genuine corruption so the
                // app can offer setup rather than only repair.
                (Some(_), None, None) => "key-only",
                (Some(key), Some(pointer), None) => {
                    let Ok(slot) = std::str::from_utf8(&pointer) else {
                        return Ok("repair");
                    };
                    if !slot.starts_with("account-")
                        || slot.len() != 137
                        || !slot.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    {
                        return Ok("repair");
                    }
                    let Some(raw) = read(slot)? else {
                        return Ok("repair");
                    };
                    let device = match super::vault_key_entry("device-id")?.get_password() {
                        Ok(value) => value,
                        Err(keyring::Error::NoEntry) => return Ok("repair"),
                        Err(_) => return Err("Secure storage unavailable".to_string()),
                    };
                    if super::library_record::matches_active(&raw, &key, BACKEND, &device, slot) {
                        "protected"
                    } else {
                        "repair"
                    }
                }
                _ => "repair",
            },
        )
    })
    .await
    .map_err(|_| "Secure storage unavailable".to_string())?
}

#[tauri::command]
pub async fn vault_key_selftest() -> serde_json::Value {
    let durable = matches!(
        tauri::async_runtime::spawn_blocking(selftest).await,
        Ok(Ok(true))
    );
    serde_json::json!({"durable": durable, "backend": BACKEND,
        "reason": (!durable).then_some("Secure storage unavailable")})
}

#[cfg(test)]
mod tests {
    use super::*;
    // Explicit invocation only, on an isolated D-Bus and temporary profile.
    // Never lock or mutate a developer's real collection in a unit run.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires isolated Secret Service and one phase per process"]
    fn isolated_secret_service() {
        let phase = std::env::var("MANORAMA_ISOLATED_PHASE").unwrap();
        if phase == "missing" || phase == "locked" {
            assert!(backend_ready().is_err());
            assert!(!matches!(selftest(), Ok(true)));
            return;
        }
        let root = std::env::var("HOME").unwrap();
        assert!(root.starts_with("/tmp/manorama-keyring-"));
        assert_eq!(
            std::env::var("XDG_DATA_HOME").unwrap(),
            format!("{root}/data")
        );
        assert!(std::env::var("DBUS_SESSION_BUS_ADDRESS")
            .unwrap()
            .starts_with("unix:"));
        assert_eq!(selftest(), Ok(true));
        let test_entry = |slot| keyring::Entry::new("manorama.library-lock.fixture", slot).unwrap();
        match phase.as_str() {
            "write" => {
                let mut key = [0; 32];
                getrandom::fill(&mut key).unwrap();
                let device = uuid::Uuid::new_v4().to_string();
                let (slot, raw) = crate::library_record::isolated_fixture(&key, &device);
                test_entry("device-mac").set_secret(&key).unwrap();
                test_entry("device-id").set_password(&device).unwrap();
                test_entry(&slot).set_secret(&raw).unwrap();
                test_entry("active").set_secret(slot.as_bytes()).unwrap();
            }
            "read" => {
                let key = test_entry("device-mac").get_secret().unwrap();
                assert_eq!(key.len(), 32);
                let device = test_entry("device-id").get_password().unwrap();
                let slot = String::from_utf8(test_entry("active").get_secret().unwrap()).unwrap();
                let raw = test_entry(&slot).get_secret().unwrap();
                let valid = |backend, id| {
                    crate::library_record::matches_active(&raw, &key, backend, id, &slot)
                };
                assert!(valid(BACKEND, &device));
                assert!(!valid("windows-native", &device));
                assert!(!valid(BACKEND, "different-device"));
            }
            _ => panic!("invalid isolated phase"),
        }
    }

    #[test]
    fn cleanup_and_confirm_even_on_failure() {
        for fault in [
            "write", "mock", "refused", "wrong", "delete", "survived", "ok",
        ] {
            let mut reads = 0;
            let mut cleaned = false;
            let result = probe(
                &[7; 32],
                |_| if fault == "write" { Err(()) } else { Ok(()) },
                || {
                    reads += 1;
                    match fault {
                        "mock" => Ok(None),
                        "refused" => Err(()),
                        "wrong" => Ok(Some(vec![1; 32])),
                        "survived" => Ok(Some(vec![7; 32])),
                        _ if reads == 1 => Ok(Some(vec![7; 32])),
                        _ => Ok(None),
                    }
                },
                || {
                    cleaned = true;
                    if fault == "delete" {
                        Err(())
                    } else {
                        Ok(())
                    }
                },
            );
            assert!(cleaned && reads >= 1);
            assert_eq!(result, fault == "ok");
        }
    }
}
