import AppKit
import ImageIO
import SwiftUI
import WebKit

enum ViewerChromeControl: String, Hashable {
    case library, position, settings, info
}

/// The app model — the native shell's whole state.
///
/// The shell does not have a library of its own. The Library is the app's
/// own web surface — the tier line, the vault meter, the pinned strips, the
/// gallery grid, the local catalogue — and the shell's job is to give it a
/// real window, a real menu bar, a real Space, and the machine's answers
/// when it asks for a folder, a private file or a vault key.
///
/// What the shell owns is the chrome and the capability. What the page owns
/// is the Library.
@MainActor
@Observable
final class AppModel {
    /// What the shell is doing, in one line.
    private(set) var status: String = "Opening the library…"
    /// The committed photograph, as the page reports it.
    private(set) var position: (index: Int, total: Int) = (0, 0)
    /// Whether a gallery is open.
    private(set) var isGalleryOpen: Bool = false
    private(set) var sidebarVisible: Bool?
    /// The open gallery's title.
    private(set) var galleryTitle: String?
    /// Whether the viewer's own chrome is showing. The floating Library
    /// capsule is chrome too — it appears and leaves with the page's
    /// pills rather than hanging over a photograph at rest.
    private(set) var viewerChromeVisible = false
    private(set) var cameraRollChrome = false
    /// Whether the gallery's opening curtain has lifted. While the veil
    /// is down the stage wants only the way back to the Library — the
    /// position cluster joins once the photograph is actually clear.
    private(set) var galleryEntered = false
    private(set) var viewerChromeRect: CGRect?
    private(set) var chromeFocusTarget: ViewerChromeControl?
    private(set) var chromeFocusRevision = 0
    /// Something the user must be told about.
    var errorMessage: String?

    /// The photographs already reported as unreadable this session — one
    /// report per photograph, so a retried frame cannot nag. Bookkeeping,
    /// not interface: nothing renders from it.
    @ObservationIgnored private var reportedFailures: Set<String> = []

    let folderStore: FolderStore
    let schemeHandler: LocalSchemeHandler
    let bridge: NativeBridge
    let coordinator = ViewerCoordinator()

    /// The folders the media handler answers for. The set changes when the
    /// user picks a folder; the handler asks about it for every photograph
    /// it serves, so the list is computed once and cached.
    let grantedRoots = GrantedRoots()
    /// The live webview, so menu commands can drive the viewer. A handle,
    /// not interface state — nothing renders from it.
    @ObservationIgnored var webViewRef: WKWebView?
    /// The Library's host window — the only window the shell ever drives.
    /// The Settings scene is never recorded here, so gallery and deep-link
    /// actions cannot land on the wrong window. Weak: a window that is
    /// released on close must not be resurrected through the delegate.
    @ObservationIgnored weak var window: NSWindow?
    /// The Library WindowGroup's identity — the AppDelegate's reopen path
    /// targets it by name rather than guessing at a scene.
    static let libraryWindowID = "library"
    /// The scene's `openWindow` action, installed by the ContentView whose
    /// environment owns it. The AppDelegate reads no environment, so this
    /// is how the Dock-reopen path mints a replacement Library window
    /// once the weak reference above has been released.
    @ObservationIgnored var openLibraryWindow: (() -> Void)?

    /// The bundle's root on disk.
    private let bundleRoot: URL

    init(bundleRoot: URL) {
        self.bundleRoot = bundleRoot

        // `--store <path>` puts the remembered folders somewhere else.
        // The default location is shared by every instance of the app, so
        // two running copies overwrite each other's grant list; the
        // boundary test gives each run its own file.
        let storeURL: URL? = {
            let arguments = CommandLine.arguments
            guard let index = arguments.firstIndex(of: "--store"), index + 1 < arguments.count else { return nil }
            return URL(fileURLWithPath: arguments[index + 1])
        }()
        // `--config <dir>` puts the app's private documents — the session,
        // the catalogue, the vault and the picker-approved roots — somewhere
        // else. The default is shared with the Tauri build, which is what
        // makes the two shells one app; a test run needs its own copy, or it
        // writes the user's catalogue.
        let configDir: URL? = {
            let arguments = CommandLine.arguments
            guard let index = arguments.firstIndex(of: "--config"), index + 1 < arguments.count else { return nil }
            return URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
        }()
        // `--seed-raw-dump <path>` answers the events page's dump picker
        // headlessly, the same seam `--seed-folder` is for the gallery
        // picker. The bridge still reads the flag itself when this is not
        // passed, so a hand-typed `manorama --seed-raw-dump …` keeps
        // working; passing it here is what makes the seam visible in the
        // one place the app's command-line surface is described.
        let seededRawDump: String? = {
            let arguments = CommandLine.arguments
            guard let index = arguments.firstIndex(of: "--seed-raw-dump"), index + 1 < arguments.count else { return nil }
            return arguments[index + 1]
        }()
        self.folderStore = FolderStore(fileURL: storeURL, configDir: configDir)
        let roots = grantedRoots
        let bridge = NativeBridge(
            folderStore: folderStore,
            grantedRoots: roots,
            configDir: configDir,
            seededRawDumpPath: seededRawDump
        )
        self.schemeHandler = LocalSchemeHandler(bundleRoot: bundleRoot, eventAssets: bridge.eventAssetRegistry)
        self.bridge = bridge
        coordinator.bridge = bridge
        // The media handler answers an absolute path only when it really is
        // inside a root the user granted. The list is read from the cache
        // the shell keeps up to date, because the handler asks on every
        // photograph it serves.
        schemeHandler.grantedRoots = { roots.all() }
        bridge.onRootsChanged = { [weak self] in
            Task { @MainActor in self?.refreshGrantedRoots() }
        }
        // The verified Library calls register_saved_gallery_roots. Do not
        // resolve folders or backfill bookmarks on the locked surface.

        // A photograph that could not be served is an error the user must
        // see. The page only knows it got a 404 and retries; the shell is
        // the one that has to say so.
        //
        // The wording has to be true. A file that is no longer on disk is
        // the folder's business and the message says so; a file that is
        // still on disk and could not be opened is the app's own failure,
        // and the message says that instead of blaming the user's
        // storage for it. Each photograph is reported once — a viewer
        // that retries a frame must not produce the same alert again and
        // again.
        schemeHandler.onMediaMissing = { [weak self] name, failure in
            // The scheme handler answers on WebKit's own queue, and the
            // alert and the status line are SwiftUI state — they are
            // published from the main actor or not at all.
            Task { @MainActor in
                guard let self else { return }
                guard !self.reportedFailures.contains(name) else { return }
                self.reportedFailures.insert(name)
                guard self.errorMessage == nil else { return }
                switch failure {
                case .gone:
                    Trace.log("media missing: \(name) — gone")
                    self.errorMessage = "\(name) is no longer in the folder. It may have been moved, renamed or deleted since the gallery was catalogued."
                    self.status = "Some photographs are missing"
                case .unreadable(let reason):
                    Trace.log("media unreadable: \(name) — \(reason)")
                    self.errorMessage = "\(name) is still in the folder, but the app could not open it: \(reason)."
                    self.status = "Some photographs could not be opened"
                }
            }
        }

        coordinator.onReady = { [weak self] in
            self?.status = "Library ready"
            // A test run asks for a folder to be added as the Library comes
            // up; the app's own add flow does the rest.
            // A test run asks for a folder to be added. The page owns the
            // signed-in account and shared-cap check; the shell only raises
            // the flag.
            if self?.bridge.hasSeededFolder == true {
                Trace.log("seeding the folder")
                self?.webViewRef?.evaluateJavaScript("window.__manoramaSeedRequested = true;")
            }
            // A dump seed is raised as a flag, not acted on here: the
            // events page owns its own configure-and-scan flow, and the
            // shell's job is to answer the picker without a human.
            if self?.bridge.hasSeededRawDump == true {
                Trace.log("seeding the raw dump")
                self?.webViewRef?.evaluateJavaScript("window.__manoramaSeedRawDumpRequested = true;")
            }
            // `--seed-drop` replays a real drop through the same pipeline —
            // pending scopes, the page's events, commit and discard all run.
            if self?.bridge.hasSeededDrop == true {
                Trace.log("seeding the drop")
                self?.bridge.receiveSeededDrop()
            }
        }
        coordinator.onPosition = { [weak self] index, _, total in
            Trace.log("position index=\(index) total=\(total)")
            self?.position = (index, total)
        }
        coordinator.onEscape = { [weak self] in Trace.log("escape"); self?.closeGallery() }

        // The page reports the gallery it has open and the photograph it is
        // on, so the shell's status bar is the shell's own.
        coordinator.onSidebar = { [weak self] visible in self?.sidebarVisible = visible }
        coordinator.onViewerMenu = { [weak self] in self?.showViewerMenu() }
        coordinator.onGalleryState = { [weak self] open, title in
            self?.isGalleryOpen = open
            self?.galleryTitle = title
            if !open {
                self?.position = (0, 0)
                self?.viewerChromeVisible = false
                self?.galleryEntered = false
                // A focus target from the closed gallery must not wait
                // around to land on controls in the next one.
                self?.chromeFocusTarget = nil
            }
        }
        coordinator.onChrome = { [weak self] visible, cameraRoll in
            self?.cameraRollChrome = cameraRoll
            self?.viewerChromeVisible = visible
        }
        coordinator.onEntered = { [weak self] raised in
            self?.galleryEntered = raised
        }
        coordinator.onChromeLayout = { [weak self] rect in
            self?.viewerChromeRect = rect
        }
        coordinator.onChromeFocus = { [weak self] control in
            self?.chromeFocusTarget = control
            self?.chromeFocusRevision += 1
        }
    }

    // MARK: - The gallery

    /// Recompute the folders the media handler answers for.
    ///
    /// Main actor: it reads the folder store's published entries and
    /// backfills bookmarks for any reachable picker-approved roots in
    /// `roots.json` (such as folders picked in the Tauri build).
    func refreshGrantedRoots() {
        // This refresh is deferred through a Task, so one queued before a
        // library_online(false) can execute after the offline transition
        // already cleared the grants and stopped the raw-dump watcher —
        // handing the access straight back. The state that matters is the
        // Library's when the refresh runs, not when it was scheduled.
        guard bridge.libraryOnline else { return }
        for root in bridge.savedGalleryRoots() {
            if folderStore.grantIfKnown(root) == nil {
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: root, isDirectory: &isDir), isDir.boolValue {
                    if let entry = folderStore.add(folder: URL(fileURLWithPath: root)) {
                        _ = folderStore.startAccess(entry)
                    }
                }
            }
        }
        folderStore.refreshAvailability()
        // The bridge owns the formula — store bookmarks plus any pending
        // drop scopes — so a refresh can never clobber a drop mid-review.
        bridge.rebuildGrantedRoots()
    }

    func toggleSidebar() {
        guard sidebarVisible != nil, !isGalleryOpen else { return }
        webViewRef?.evaluateJavaScript("""
            (() => {
              const toggle = document.querySelector('.mac-sidebar-toggle')
              if (toggle && !toggle.closest('[inert]') && !document.querySelector('dialog[open]')) toggle.click()
            })()
            """)
    }

    // Ordinary galleries have no Camera Roll menu. Offer the same native
    // viewer actions even when the floating controls have faded away.
    private func showViewerMenu() {
        // Only the macOS 26 page reports its curtain lifting. Before that the
        // click itself is the evidence: it landed on the stage.
        if #available(macOS 26.0, *), !galleryEntered { return }
        guard isGalleryOpen, let view = webViewRef,
              let window = view.window, window.isKeyWindow else { return }
        let menu = NSMenu()
        let choices: [(String, ViewerChromeControl)] = [
            ("Photo Picker", .position), ("Gallery Settings", .settings), ("Info", .info)
        ]
        for (name, control) in choices {
            let item = menu.addItem(withTitle: name, action: #selector(chooseViewerAction(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = control.rawValue
        }
        let point = view.convert(window.mouseLocationOutsideOfEventStream, from: nil)
        menu.popUp(positioning: nil, at: point, in: view)
    }

    @objc private func chooseViewerAction(_ sender: NSMenuItem) {
        guard isGalleryOpen, let name = sender.representedObject as? String,
              let control = ViewerChromeControl(rawValue: name) else { return }
        webViewRef?.evaluateJavaScript("window.__manoramaShell?.activateControl('\(control.rawValue)');")
    }

    /// Refresh the Library.
    ///
    /// The Library owns its own refresh, so the command asks it to. Reloading
    /// the page would close the open gallery and lock the offline Library; it
    /// is kept for a page with no Library mounted to answer.
    func refreshLibrary() {
        guard let webView = webViewRef else { return }
        let ask = "typeof window.__manoramaRefresh === 'function' ? (window.__manoramaRefresh(), 'asked') : 'absent'"
        webView.evaluateJavaScript(ask) { [weak webView] answer, _ in
            if answer as? String != "asked" { webView?.reload() }
        }
    }

    /// Leave the gallery and go back to the Library.
    func closeGallery() {
        webViewRef?.evaluateJavaScript("window.__manoramaCloseGallery && window.__manoramaCloseGallery();")
    }

    func activateControl(_ control: ViewerChromeControl) {
        guard isGalleryOpen, viewerChromeVisible, let webView = webViewRef else { return }
        webView.window?.makeFirstResponder(webView)
        webView.evaluateJavaScript("window.__manoramaShell?.activateControl('\(control.rawValue)');")
    }

    func setChromeActive(_ active: Bool) {
        webViewRef?.evaluateJavaScript("window.__manoramaShell?.setChromeActive(\(active));")
    }

    func focusViewerStage() {
        guard let webView = webViewRef else { return }
        webView.window?.makeFirstResponder(webView)
        webView.evaluateJavaScript("window.__manoramaShell?.focusStage();")
    }

    /// The page asked for the next/previous photograph.
    func step(_ delta: Int, in webView: WKWebView?) {
        guard let webView, isGalleryOpen else { return }
        let total = position.total
        guard total > 0 else { return }
        let next = (position.index + delta + total) % total
        webView.evaluateJavaScript("window.__manoramaShell && window.__manoramaShell.goTo(\(next));")
    }

    /// The page asked for a specific photograph.
    func goTo(_ index: Int, in webView: WKWebView?) {
        guard let webView else { return }
        webView.evaluateJavaScript("window.__manoramaShell && window.__manoramaShell.goTo(\(index));")
    }

    // MARK: - The window

    /// Configure the host window's canvas. Unlike Tauri's `tauri.conf.json`
    /// (which overlaid a hidden titlebar via `.fullSizeContentView`), the
    /// hiddenTitleBar scene style extends the webview beneath the traffic
    /// lights — the page uses the shared `data-macos-shell` inset to keep
    /// its temporary chrome below them.
    ///
    /// The guard is per window, not per app lifetime: closing the Library
    /// and reopening it can hand the scene a different NSWindow, and that
    /// window still needs its chrome configured.
    ///
    /// Note: `configureWindow` is called from `WindowAccessor.updateNSView`,
    /// so we must not call `setFrameAutosaveName` here (which triggers
    /// `windowDidResize` → SwiftUI view update → `updateNSView`). The
    /// `window` handle itself is `@ObservationIgnored`, so recording it
    /// cannot re-trigger the representable's update cycle.
    /// Bring the Library window back, however it went away. An existing
    /// window is ordered front (out of the Dock first); a released one is
    /// re-minted through the scene's opener. Shared by the Window menu item
    /// and the AppDelegate's reopen and deep-link paths, so there is exactly
    /// one answer to "the user wants the window".
    func reopenLibrary() {
        if let window {
            if window.isMiniaturized {
                window.deminiaturize(nil)
            }
            window.makeKeyAndOrderFront(nil)
        } else {
            // The weak reference is gone — the Library window was closed
            // (or never mounted). Restore it through the scene's own opener;
            // the deep-link readiness reset keeps a staged URL deliverable
            // to the fresh webview.
            bridge.resetDeepLinkReadiness()
            openLibraryWindow?()
        }
    }

    func configureWindow(_ window: NSWindow) {
        if self.window !== window {
            self.window = window
        }
        applyWindowChrome(window)
        guard !configuredWindows.contains(window) else { return }
        configuredWindows.add(window)
        // The attach callback can run while SwiftUI is still constructing
        // the window — and SwiftUI's own chrome setup lands after it,
        // silently resetting the transparent titlebar on the launches
        // where the attach happened to be early. Re-assert once the
        // window is visible: by then the scene's construction has
        // finished, so this write is the one that stays.
        guard !window.isVisible else { return }
        let center = NotificationCenter.default
        var token: NSObjectProtocol?
        token = center.addObserver(
            forName: NSWindow.didChangeOcclusionStateNotification,
            object: window,
            queue: .main
        ) { [weak self, weak window] _ in
            MainActor.assumeIsolated {
                guard let self, let window,
                      window.occlusionState.contains(.visible) else { return }
                self.applyWindowChrome(window)
                if let token {
                    NotificationCenter.default.removeObserver(token)
                }
            }
        }
    }

    /// The shell's own chrome on a Library window — applied idempotently,
    /// because the same set lands at attach and again at visibility.
    /// The hiddenTitleBar scene style owns the titlebar itself; what stays
    /// here is what the style does not cover.
    private func applyWindowChrome(_ window: NSWindow) {
        window.backgroundColor = NSColor(red: 0x11 / 255.0, green: 0x13 / 255.0, blue: 0x12 / 255.0, alpha: 1.0)
        window.isMovableByWindowBackground = false
        // The hiddenTitleBar style marks the window fullScreenNone,
        // which disables the green light and ⌃⌘F outright. Restoring
        // the transition means removing the refusal, not just asking.
        window.collectionBehavior.remove(.fullScreenNone)
        window.collectionBehavior.insert(.fullScreenPrimary)
    }

    /// The windows whose chrome has been configured. Weakly held: a dead
    /// window's identifier leaves the set with the window, so a new window
    /// cannot inherit the mark through a reused address.
    @ObservationIgnored private var configuredWindows = NSHashTable<NSWindow>.weakObjects()

    /// The UserDefaults key the Settings scene writes and the launch
    /// decision reads — one source of truth for both sides.
    static let launchFullScreenDefaultsKey = "openInFullScreen"

    /// Apply the launch window mode, once per process.
    ///
    /// The contract:
    ///   * `--windowed` is a test override and always wins.
    ///   * Otherwise the "Open in full screen" setting decides whether the
    ///     window enters its own Space.
    ///   * The saved window frame restores either way — the preference
    ///     governs only fullscreen, and only at launch. Reopening the
    ///     Library or handing it a deep link never re-applies it.
    ///   * A fullscreen record left over from the kiosk era does not get
    ///     to defeat the windowed default: a launch that decided
    ///     "windowed" undoes one restored fullscreen entry.
    func applyLaunchWindowMode() {
        guard !didApplyLaunchMode, let window else { return }
        didApplyLaunchMode = true
        let wantFullScreen = !CommandLine.arguments.contains("--windowed")
            && UserDefaults.standard.bool(forKey: Self.launchFullScreenDefaultsKey)
        if wantFullScreen {
            enterFullScreenOnce(window)
        } else {
            leaveFullScreenIfRestored(window)
        }
    }

    /// Whether the launch mode has already been applied.
    @ObservationIgnored private var didApplyLaunchMode = false
    /// The observer used while the launch mode is pending.
    @ObservationIgnored private var launchModeObserver: NSObjectProtocol?
    /// Retires a pending launch-mode request if its window goes away.
    @ObservationIgnored private var launchModeCloseObserver: NSObjectProtocol?
    /// Retires the restoration correction once the window is on screen —
    /// a person cannot act before then, so every entry after visibility
    /// is intent.
    @ObservationIgnored private var launchModeVisibilityObserver: NSObjectProtocol?
    /// Marks the start of a fullscreen entry so the grace deadline does
    /// not retire the watch mid-transition (#252).
    @ObservationIgnored private var launchModeWillEnterObserver: NSObjectProtocol?
    /// A fullscreen entry has begun but not yet finished. The grace
    /// deadline checks it before retiring the watch.
    @ObservationIgnored private var launchModeEntryPending = false
    /// The post-visibility grace has ended; a pending transition that
    /// completes or fails after this retires the watch itself.
    @ObservationIgnored private var launchModeGraceExpired = false

    /// Enter fullscreen once the window is ready — only if the launch
    /// decision asked for it and the window is not already there. AppKit
    /// will not animate a window into a Space before it is on screen, so a
    /// window that is not yet visible is deferred to the occlusion-state
    /// notification rather than an arbitrary timer.
    private func enterFullScreenOnce(_ window: NSWindow) {
        guard !window.styleMask.contains(.fullScreen) else { return }
        if window.isVisible {
            window.toggleFullScreen(nil)
            return
        }
        let center = NotificationCenter.default
        // The observer stays armed until the window is actually visible —
        // an occlusion notification about any other state does not let the
        // transition run, so it must not consume the pending request.
        launchModeObserver = center.addObserver(
            forName: NSWindow.didChangeOcclusionStateNotification,
            object: window,
            queue: .main
        ) { [weak self, weak window] _ in
            // The observer runs on the main queue, so the main actor is
            // already where this executes.
            MainActor.assumeIsolated {
                guard let window,
                      window.occlusionState.contains(.visible) else { return }
                self?.disarmLaunchMode()
                guard !window.styleMask.contains(.fullScreen) else { return }
                window.toggleFullScreen(nil)
            }
        }
        launchModeCloseObserver = center.addObserver(
            forName: NSWindow.willCloseNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.disarmLaunchMode() }
        }
        // The visibility check above races the order-in: if the window
        // became visible before the observer landed, act now.
        if window.isVisible {
            disarmLaunchMode()
            window.toggleFullScreen(nil)
        }
    }

    /// Undo a fullscreen the window restored on its own. A launch that
    /// decided "windowed" can still arrive in a Space when the system
    /// resumes an old fullscreen record — one that predates the setting.
    /// That record is corrected once: the first fullscreen entry the
    /// window makes is judged by what caused it, not by when it lands.
    /// A user action — the green light, the View menu, ⌃⌘F — always
    /// arrives behind a real input event; a restoration record is the
    /// system replaying saved state and arrives behind none. Only the
    /// second is undone. Once any entry has been judged the observer
    /// retires — there is no second record to correct.
    private func leaveFullScreenIfRestored(_ window: NSWindow) {
        if window.styleMask.contains(.fullScreen) {
            window.toggleFullScreen(nil)
            return
        }
        let center = NotificationCenter.default
        launchModeWillEnterObserver = center.addObserver(
            forName: NSWindow.willEnterFullScreenNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.launchModeEntryPending = true }
        }
        launchModeObserver = center.addObserver(
            forName: NSWindow.didEnterFullScreenNotification,
            object: window,
            queue: .main
        ) { [weak self, weak window] _ in
            MainActor.assumeIsolated {
                let windowFullScreen = window?.styleMask.contains(.fullScreen) ?? false
                let fromInput = Self.fullscreenCameFromInput()
                Trace.log("launch-mode: fullscreen entry — fullScreen=\(windowFullScreen) fromInput=\(fromInput)")
                self?.launchModeEntryPending = false
                self?.disarmLaunchMode()
                guard let window,
                      window.styleMask.contains(.fullScreen),
                      !fromInput else { return }
                // AppKit absorbs a toggle issued synchronously inside
                // didEnterFullScreen — the transition is still settling.
                // Defer the undo a tick so it lands on a stable state.
                DispatchQueue.main.async { [weak window] in
                    MainActor.assumeIsolated { window?.toggleFullScreen(nil) }
                }
            }
        }
        // A transition that fails mid-flight never posts didEnter — and
        // `windowDidFailToEnterFullScreen` is delegate-only, so no
        // notification exists to clear `launchModeEntryPending`. The
        // watch then lingers until the next entry or the window's close;
        // a stale watch can only see entries it would judge user-driven
        // anyway, so lingering is harmless.
        launchModeCloseObserver = center.addObserver(
            forName: NSWindow.willCloseNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.disarmLaunchMode() }
        }
        // The watch ends on a grace after first visibility, not on
        // visibility itself: the saved Space record's migration can land
        // just after the window ordered in — the entry is still the
        // system's replay, and an observer retired on `.visible` never
        // sees it (#252). The grace stays short: restoration replays in
        // the launch beat, while a person's route to fullscreen — a key,
        // a menu pick, the green light — takes longer and always arrives
        // behind a real input event anyway.
        if window.isVisible {
            scheduleProbeFullScreenEntry(window)
            scheduleLaunchModeDisarm()
        } else {
            launchModeVisibilityObserver = center.addObserver(
                forName: NSWindow.didChangeOcclusionStateNotification,
                object: window,
                queue: .main
            ) { [weak self, weak window] _ in
                MainActor.assumeIsolated {
                    guard let self, let window,
                          window.occlusionState.contains(.visible) else { return }
                    if let token = self.launchModeVisibilityObserver {
                        center.removeObserver(token)
                        self.launchModeVisibilityObserver = nil
                    }
                    self.scheduleProbeFullScreenEntry(window)
                    self.scheduleLaunchModeDisarm()
                }
            }
        }
    }

    /// Retire the correction's watch two seconds after the window has
    /// appeared — far longer than the system's restoration replay and far
    /// shorter than any route a person has to the fullscreen control
    /// (#252).
    private func scheduleLaunchModeDisarm() {
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(2)) { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.launchModeGraceExpired = true
                // A transition that began inside the grace can finish
                // after it — disarming now would retire the watch
                // mid-flight and let the restored entry stand. The
                // pending didEnter judges the entry and retires the
                // watch itself.
                guard !self.launchModeEntryPending else { return }
                self.disarmLaunchMode()
            }
        }
    }

    /// A test seam: `--probe-enter-fullscreen` makes the app drive its own
    /// fullscreen entry shortly after the window first appears — a real
    /// `toggleFullScreen` with no input event in flight, which is exactly
    /// how a saved Space record's entry arrives (#252). The focus suite
    /// watches whether the windowed correction undoes it.
    private func scheduleProbeFullScreenEntry(_ window: NSWindow) {
        guard CommandLine.arguments.contains("--probe-enter-fullscreen") else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(500)) { [weak window] in
            MainActor.assumeIsolated {
                Trace.log("launch-mode: probe enters fullscreen")
                window?.toggleFullScreen(nil)
            }
        }
    }

    /// Whether the event that entered fullscreen was a person's input.
    /// Every supported way of asking — keyboard equivalent, menu pick,
    /// zoom button — dispatches from a real input event; a window that
    /// enters fullscreen with none in flight was moved by the system.
    private static func fullscreenCameFromInput() -> Bool {
        switch NSApp.currentEvent?.type {
        case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown:
            return true
        default:
            return false
        }
    }

    /// Drop the pending launch-mode observers, if any.
    private func disarmLaunchMode() {
        let center = NotificationCenter.default
        if let launchModeObserver { center.removeObserver(launchModeObserver) }
        if let launchModeCloseObserver { center.removeObserver(launchModeCloseObserver) }
        if let launchModeVisibilityObserver { center.removeObserver(launchModeVisibilityObserver) }
        if let launchModeWillEnterObserver { center.removeObserver(launchModeWillEnterObserver) }
        launchModeObserver = nil
        launchModeCloseObserver = nil
        launchModeVisibilityObserver = nil
        launchModeWillEnterObserver = nil
        launchModeEntryPending = false
        launchModeGraceExpired = false
    }

    // MARK: - The probe

    /// The probe hook: `--eval <expression>` asks the page a question and
    /// writes the answer to the trace.
    ///
    /// The expression is re-asked on a timer rather than once, because the
    /// page is not ready when the app launches — a probe that asks "how
    /// many frames are mounted?" before a gallery is open gets zero, and
    /// a one-shot probe would stop there forever. Re-asking is what lets a
    /// probe wait for the thing it cares about and then act on it.
    func startEvalProbe() {
        let arguments = CommandLine.arguments
        guard let evalIndex = arguments.firstIndex(of: "--eval"),
              evalIndex + 1 < arguments.count else { return }
        ask(arguments[evalIndex + 1])
    }

    /// Ask the page the probe's question, and come back for the answer
    /// half a second later.
    private func ask(_ expression: String) {
        guard let webView = webViewRef else { return }
        eval(expression, in: webView)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            self?.ask(expression)
        }
    }

    /// Ask the page one question and record the answer.
    func eval(_ expression: String, in webView: WKWebView?) {
        guard let webView else {
            Trace.log("eval \(expression) — no webview")
            return
        }
        webView.evaluateJavaScript(expression) { value, error in
            if let error {
                Trace.log("eval \(expression) → error \(error.localizedDescription)")
            } else if let value {
                Trace.log("eval \(expression) → \(value)")
            } else {
                Trace.log("eval \(expression) → nil")
            }
        }
    }
}
