import Capacitor
import Network

/// The web layer's cover warm-up spends bytes the owner never asked for
/// photograph by photograph, so it stands down on connections the owner
/// would rather not spend: cellular and hotspot (`NWPath.isExpensive`) and
/// Low Data mode (`isConstrained`). WKWebView has no `navigator.connection`,
/// so this one-method bridge is the only way the platform's answer reaches
/// the Library.
///
/// The monitor starts with the plugin rather than per call: a path is only
/// ever delivered asynchronously, and by the time the Library exists the
/// first answer has long arrived. Before it does, the plugin reports no
/// constraint — an unknown path is not consent to spend data, but neither
/// is it a report the owner asked to save it.
@objc(NetworkStatusPlugin)
public class NetworkStatusPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NetworkStatusPlugin"
    public let jsName = "NetworkStatus"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
    ]

    private let queue = DispatchQueue(label: "in.thecontrarian.manorama.network-status", qos: .utility)
    private let pathMonitor = NWPathMonitor()
    private let stateLock = NSLock()
    private var expensive = false
    private var constrainedLowData = false

    public override func load() {
        super.load()
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            self.stateLock.lock()
            self.expensive = path.isExpensive
            self.constrainedLowData = path.isConstrained
            self.stateLock.unlock()
        }
        pathMonitor.start(queue: queue)
    }

    deinit {
        pathMonitor.cancel()
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        stateLock.lock()
        let answer: [String: Any] = ["metered": expensive, "constrained": constrainedLowData]
        stateLock.unlock()
        call.resolve(answer)
    }
}
