import Foundation

/// The host owns power/thermal observations, source authorisation, and task
/// grants. Absence of a background grant must never imply permission.
struct PreparationConditions: Sendable {
  var authorised: Bool
  var unlocked: Bool
  var foreground: Bool
  var granted: Bool
  var lowPower: Bool
  var hot: Bool
  var interacting: Bool

  var allowed: Bool {
    authorised && unlocked && (foreground || granted) && !lowPower && !hot && !interacting
  }
}

extension Search {
  /// Foreground and OS-granted tasks run the same bounded work. An
  /// explicit cancel/clear invalidates the token independently of the loop.
  func prepareWhileAllowed(
    _ id: UUID,
    conditions: @Sendable () async -> PreparationConditions,
    onProgress: @Sendable (Progress) async -> Void
  ) async throws {
    var status = try progress(id)
    while status.pending > 0 {
      let current = await conditions()
      _ = try progress(id)
      guard current.authorised else {
        try clear()
        throw SearchError.stale
      }
      guard current.allowed, !Task.isCancelled else {
        try pause(id)
        throw SearchError.paused
      }
      status = try await prepare(id, limit: current.foreground ? 8 : 16)
      await onProgress(status)
      await Task.yield()
    }
  }
}
