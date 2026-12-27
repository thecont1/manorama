import Foundation
import SQLite3

/// Dedicated directory under the shell's private, account-scoped Application
/// Support root. Only binary features, never source pixels or thumbnails.
struct PrintStore: CheckpointStore {
  let directory: URL
  private var file: URL { directory.appendingPathComponent("visual.sqlite") }
  private enum Failure: Error {
    case io, corrupt
    case sqlite(Int32)
  }
  private typealias DB = OpaquePointer

  private func check(_ code: Int32) throws {
    if code == SQLITE_NOTADB || code == SQLITE_CORRUPT { throw Failure.corrupt }
    guard [SQLITE_OK, SQLITE_DONE, SQLITE_ROW].contains(code) else { throw Failure.sqlite(code) }
  }

  private func withDB<T>(_ body: (DB) throws -> T) throws -> T {
    let fm = FileManager.default
    var attrs: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
    #if os(iOS)
      attrs[.protectionKey] = FileProtectionType.complete
    #endif
    try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: attrs)
    var root = directory
    guard try root.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
      throw Failure.io
    }
    try fm.setAttributes(attrs, ofItemAtPath: root.path)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try root.setResourceValues(values)
    attrs[.posixPermissions] = 0o600
    if !fm.fileExists(atPath: file.path) {
      try Data().write(to: file, options: .withoutOverwriting)
    }
    guard try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
      throw Failure.io
    }
    try fm.setAttributes(attrs, ofItemAtPath: file.path)
    var handle: DB?
    defer { if let handle { sqlite3_close(handle) } }
    // macOS aliases /var to /private/var. Resolve only the trusted parent;
    // SQLite must still refuse a link at the database leaf.
    guard let parent = realpath(directory.path, nil) else { throw Failure.io }
    defer { free(parent) }
    let path = String(cString: parent) + "/" + file.lastPathComponent
    try check(sqlite3_open_v2(path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, nil))
    guard let db = handle else { throw Failure.io }
    try check(
      sqlite3_exec(
        db,
        """
        PRAGMA page_size=16384;
        PRAGMA journal_mode=DELETE;
        PRAGMA secure_delete=ON;
        PRAGMA temp_store=MEMORY;
        -- A rowid table keeps the large vector out of the key b-tree.
        CREATE TABLE IF NOT EXISTS prints(k BLOB NOT NULL UNIQUE,v BLOB NOT NULL);
        """, nil, nil, nil))
    return try body(db)
  }

  func load() throws -> Checkpoint? {
    do {
      return try withDB { db -> Checkpoint? in
        var stmt: DB?
        defer { sqlite3_finalize(stmt) }
        try check(sqlite3_prepare_v2(db, "SELECT k,v FROM prints ORDER BY k", -1, &stmt, nil))
        let decoder = PropertyListDecoder()
        var state: Checkpoint?
        while true {
          let rc = sqlite3_step(stmt)
          try check(rc)
          if rc == SQLITE_DONE { return state }
          let key = sqlite3_column_bytes(stmt, 0)
          let length = sqlite3_column_bytes(stmt, 1)
          guard key <= 16384, length > 0, length <= 65536 else { throw Failure.corrupt }
          let data = Data(bytes: sqlite3_column_blob(stmt, 1)!, count: Int(length))
          if key == 0 {
            state = try decoder.decode(Checkpoint.self, from: data)
          } else {
            guard
              let name = String(
                bytes: Data(bytes: sqlite3_column_blob(stmt, 0)!, count: Int(key)),
                encoding: .utf8), state != nil
            else { throw Failure.corrupt }
            state?.rows[name] = try decoder.decode(PrintRow.self, from: data)
          }
        }
      }
    } catch Failure.corrupt {
      try erase()
      return nil
    } catch is DecodingError {
      try erase()
      return nil
    }
  }

  func save(_ state: Checkpoint, changed: Set<String>?) throws {
    try withDB { db in
      try check(sqlite3_exec(db, "BEGIN IMMEDIATE", nil, nil, nil))
      var stmt: DB?
      defer { sqlite3_finalize(stmt) }
      try check(sqlite3_prepare_v2(db, "INSERT OR REPLACE INTO prints VALUES(?,?)", -1, &stmt, nil))
      let encoder = PropertyListEncoder()
      encoder.outputFormat = .binary
      func put<T: Encodable>(_ name: String, _ row: T) throws {
        let data = try encoder.encode(row)
        try check(sqlite3_reset(stmt))
        let copy = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        if name.isEmpty {
          try check(sqlite3_bind_zeroblob(stmt, 1, 0))
        } else {
          try check(sqlite3_bind_blob(stmt, 1, name, Int32(name.utf8.count), copy))
        }
        try data.withUnsafeBytes {
          try check(sqlite3_bind_blob(stmt, 2, $0.baseAddress, Int32(data.count), copy))
        }
        try check(sqlite3_step(stmt))
      }
      if let changed {
        for key in changed { if let row = state.rows[key] { try put(key, row) } }
      } else {
        try check(sqlite3_exec(db, "DELETE FROM prints", nil, nil, nil))
        try put("", Checkpoint(source: state.source, signature: state.signature, rows: [:]))
        for (key, row) in state.rows { try put(key, row) }
      }
      try check(sqlite3_exec(db, "COMMIT", nil, nil, nil))
    }
  }

  func erase() throws {
    for suffix in ["", "-journal", "-shm", "-wal"] {
      let path = file.path + suffix
      if FileManager.default.fileExists(atPath: path) {
        try FileManager.default.removeItem(atPath: path)
      }
    }
  }
}
