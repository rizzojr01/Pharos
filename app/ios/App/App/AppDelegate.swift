import UIKit
import Capacitor
import WebKit
#if canImport(MWDATCore)
import MWDATCore
#endif

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        #if canImport(MWDATCore)
        // Meta Wearables toolkit must be configured once before any other
        // SDK call (idempotent wrapper around `try Wearables.configure()`).
        GlassesFrameSource.ensureConfigured()
        #endif
        #if DEBUG
        // Simulator driver (see app/src/lib/simTest.ts): debug builds only.
        SimTestBridge.startListening()
        #endif
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    // Pre-scene entry points. Under the UIScene lifecycle (SceneDelegate)
    // UIKit routes link opens to the scene instead; both share the
    // handlers below so behavior is identical either way.
    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return Self.handleOpen(url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return Self.handleActivity(userActivity, restorationHandler: restorationHandler)
    }

    @discardableResult
    static func handleOpen(_ url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        #if canImport(MWDATCore)
        // Meta AI app link-flow callbacks (registration / permission
        // grants) come back through the `pharos` URL scheme; hand every
        // URL to the toolkit first — it ignores ones it doesn't own.
        Task { _ = try? await Wearables.shared.handleUrl(url) }
        #endif
        // Keep this call so Capacitor's App API can track app URL opens.
        return ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url, options: options)
    }

    @discardableResult
    static func handleActivity(_ userActivity: NSUserActivity,
                               restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void = { _ in }) -> Bool {
        #if canImport(MWDATCore)
        // The Meta AI registration callback can arrive as a universal link
        // (https://pharos-nl.fly.dev/glasses...) instead of the pharos://
        // scheme; forward it to the toolkit the same way as openUrl.
        if userActivity.activityType == NSUserActivityTypeBrowsingWeb,
           let url = userActivity.webpageURL {
            Task { _ = try? await Wearables.shared.handleUrl(url) }
        }
        #endif
        // Keep this call so Capacitor's App API sees Universal Links.
        return ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: userActivity, restorationHandler: restorationHandler)
    }

}

#if DEBUG
/// Simulator driver, native half (debug builds only).
///
/// tools/regression/sim_walk.sh writes `Documents/simtest/command.json`
/// (`{id, action, params}`) into the app's container and then posts the
/// Darwin notification `org.pharos.simtest.command` with
/// `xcrun simctl spawn <device> notifyutil -p ...`. That path shows no
/// system dialog (a `pharos://` link opened by simctl asks "Open in
/// Pharos?", which a script cannot answer). The command is forwarded to the
/// web app as a `pharos-simtest` DOM event; the web side only listens in a
/// VITE_SIMTEST=1 build, so a normal debug build receives it and ignores it.
enum SimTestBridge {
    static let notificationName = "org.pharos.simtest.command"

    static func startListening() {
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            nil,
            { _, _, _, _, _ in SimTestBridge.commandPosted() },
            notificationName as CFString,
            nil,
            .deliverImmediately
        )
    }

    static func commandPosted() {
        guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
              let data = try? Data(contentsOf: docs.appendingPathComponent("simtest/command.json")),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let action = obj["action"] as? String else { return }
        let params = obj["params"] as? [String: String] ?? [:]
        let id = obj["id"] as? String ?? ""
        dispatch(action: action, params: params, id: id)
    }

    static func dispatch(action: String, params: [String: String], id: String, attempt: Int = 0) {
        // Native-only actions are handled here; the web side only logs the
        // acknowledgement (simTest.ts "inject-batch").
        if action == "inject-batch" && attempt == 0 {
            let n = Int(params["n"] ?? "") ?? 5
            if let p = BackgroundLocationPlugin.debugInstance { p.debugInjectBatch(n) }
            else { NSLog("[SimTest] inject-batch: BackgroundLocation plugin not loaded") }
        }
        DispatchQueue.main.async {
            guard let webView = bridgeWebView() else {
                // Cold launch: the bridge may not exist yet. Retry for ~10 s.
                if attempt < 40 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                        dispatch(action: action, params: params, id: id, attempt: attempt + 1)
                    }
                }
                return
            }
            let payload: [String: Any] = ["action": action, "params": params, "id": id]
            guard let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else { return }
            let js = "window.dispatchEvent(new CustomEvent('pharos-simtest', { detail: \(json) }));"
            webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private static func bridgeWebView() -> WKWebView? {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows {
                if let vc = window.rootViewController as? CAPBridgeViewController,
                   let webView = vc.bridge?.webView {
                    return webView
                }
            }
        }
        return nil
    }
}
#endif
