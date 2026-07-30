//
//  GeoFixPlugin.swift
//
//  Optional "Precise fix" source: Google ARCore Geospatial (VPS). An
//  ARKit world-tracking session feeds camera frames to a GARSession,
//  which localizes them against Street View-derived features and returns
//  a geospatial camera transform — typically sub-meter position and a
//  degree-scale heading where imagery coverage is good, versus the
//  15-25 m / 30-45 deg GPS+compass reality of an urban canyon.
//
//  This plugin only *produces* fixes, streamed to JS as "geoFix" listener
//  events at ~1 Hz while Earth tracking is established; the substitution
//  policy (freshness, accuracy thresholds, fallback to GPS) lives in
//  app/src/lib/geoFix.ts so it is unit-testable. Navigation never depends
//  on VPS: no fixes simply means GPS + snap-to-route behavior continues.
//
//  Camera ownership — UNIFIED SESSION: while this tracker runs, its
//  ARSession is the app's ONLY camera owner. PathScout segmentation and
//  the scene describer pull their frames from here (converted to the
//  portrait BGRA layout their pipelines expect) instead of opening their
//  own AVCaptureSession. That means lifting the phone — the moment the
//  camera sees the most localizable scenery — IMPROVES VPS localization
//  instead of pausing it, and there are no pause/relocalize gaps. With
//  the toggle off, PathScout's own capture session behaves exactly as it
//  always did.
//
//  Requires an API key in Info.plist under "ARCoreAPIKey" (Google Cloud
//  project with the ARCore API enabled, key restricted to this bundle
//  id). Without a key, isAvailable() reports unavailable and the toggle
//  stays hidden.
//

import ARKit
import ARCore
import Capacitor
import CoreLocation
import Foundation

@objc(GeoFixPlugin)
public class GeoFixPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "GeoFixPlugin"
    public let jsName = "GeoFix"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable",          returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start",                returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop",                 returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause",                returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume",               returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkVpsAvailability", returnType: CAPPluginReturnPromise),
    ]

    private let tracker = GeoFixTracker.shared

    override public func load() {
        tracker.onFix = { [weak self] fix in
            self?.notifyListeners("geoFix", data: fix)
        }
    }

    private static var apiKey: String {
        (Bundle.main.object(forInfoDictionaryKey: "ARCoreAPIKey") as? String) ?? ""
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        call.resolve([
            "available": !Self.apiKey.isEmpty
                && ARWorldTrackingConfiguration.isSupported,
            "hasApiKey": !Self.apiKey.isEmpty,
        ])
    }

    @objc func start(_ call: CAPPluginCall) {
        guard !Self.apiKey.isEmpty else {
            call.reject("No ARCore API key configured (Info.plist ARCoreAPIKey).")
            return
        }
        do {
            try tracker.start(apiKey: Self.apiKey)
            call.resolve()
        } catch {
            call.reject("Precise fix could not start: \(error.localizedDescription)")
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        tracker.stopVps()
        call.resolve()
    }

    /// Release the camera for PathScout's capture session (lift-to-scan).
    @objc func pause(_ call: CAPPluginCall) {
        tracker.pause()
        call.resolve()
    }

    @objc func resume(_ call: CAPPluginCall) {
        tracker.resume()
        call.resolve()
    }

    @objc func checkVpsAvailability(_ call: CAPPluginCall) {
        guard let lat = call.getDouble("lat"), let lon = call.getDouble("lon") else {
            call.reject("lat and lon are required")
            return
        }
        guard !Self.apiKey.isEmpty else {
            call.resolve(["available": false, "reason": "no_api_key"])
            return
        }
        tracker.checkVps(
            apiKey: Self.apiKey,
            coordinate: CLLocationCoordinate2D(latitude: lat, longitude: lon)
        ) { available in
            call.resolve(["available": available])
        }
    }
}

/// Portrait-orientation LiDAR depth snapshot (see latestPortraitDepth).
struct PortraitDepth {
    /// Row-major, width x height, meters (line-of-sight).
    let depth: [Float]
    /// ARConfidenceLevel raw values (0 low / 1 medium / 2 high), same
    /// layout as depth; nil when ARKit supplied no confidence map.
    let confidence: [UInt8]?
    let width: Int
    let height: Int
}

// MARK: - Tracker (ARSession + GARSession)

final class GeoFixTracker: NSObject, ARSessionDelegate {

    /// Single shared instance: the tracker doubles as the app-wide camera
    /// frame source while running (see the unified-session note above),
    /// so PathScoutPlugin needs to reach the same object.
    static let shared = GeoFixTracker()

    /// Emitted at most once per `minFixIntervalS` while Earth tracking.
    var onFix: (([String: Any]) -> Void)?

    private var arSession: ARSession?
    private var garSession: GARSession?
    private var running = false
    private var pausedForCamera = false
    /// True when the session runs WITHOUT a GARSession -- LiDAR-depth-only
    /// mode, started by PathScout when Depth is on but VPS is off. No API
    /// key, no ARCore, no frames leave the device.
    private var cameraOnly = false
    /// Set by PathScoutPlugin while its scan loop is the frame consumer;
    /// gates whether a VPS shutdown downgrades to camera-only (depth still
    /// needed) or stops the camera entirely.
    var scanConsumerActive = false
    private var lastFixAt: CFAbsoluteTime = 0
    private let minFixIntervalS: CFAbsoluteTime = 1.0

    // Latest camera frame for the segmentation/description consumers.
    // Retaining exactly one buffer (replaced every frame) is safe with
    // ARKit's pool; retaining more would starve it.
    private let frameLock = NSLock()
    private var latestPixelBuffer: CVPixelBuffer?
    // LiDAR scene depth riding the same frames (nil on non-LiDAR devices
    // or when wantSceneDepth is off). Same one-buffer retention rule.
    private var latestDepthMap: CVPixelBuffer?
    private var latestDepthConfidence: CVPixelBuffer?
    private static let ciContext = CIContext(options: [.cacheIntermediates: false])

    /// Set by PathScoutPlugin when the depth feature is enabled. Effective
    /// only on devices supporting LiDAR scene depth; re-runs the AR
    /// configuration when toggled mid-session (legal, keeps tracking).
    var wantSceneDepth = false {
        didSet {
            guard wantSceneDepth != oldValue, running, !pausedForCamera else { return }
            runARConfiguration()
        }
    }

    /// LiDAR scene-depth capability (device-level).
    static var lidarSupported: Bool { sceneDepthSemantics != nil }

    private static var sceneDepthSemantics: ARConfiguration.FrameSemantics? {
        if ARWorldTrackingConfiguration.supportsFrameSemantics(.smoothedSceneDepth) {
            // Temporally fused: less flicker for spoken distances.
            return .smoothedSceneDepth
        }
        if ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth) {
            return .sceneDepth
        }
        return nil // effectively the LiDAR-device gate
    }

    /// True while this tracker owns the camera and can serve frames.
    var isProvidingFrames: Bool { running && !pausedForCamera }

    /// True when frames currently carry LiDAR depth.
    var lidarDepthAvailable: Bool {
        isProvidingFrames && wantSceneDepth && Self.sceneDepthSemantics != nil
    }

    /// Latest ARKit frame converted to the portrait 32BGRA layout the
    /// PathScout pipelines expect (ARKit captures landscape YCbCr).
    /// One CoreImage render per call — scans run every ~3 s, negligible.
    func latestPortraitBGRAFrame() -> CVPixelBuffer? {
        frameLock.lock()
        let raw = latestPixelBuffer
        frameLock.unlock()
        guard let raw else { return nil }
        let image = CIImage(cvPixelBuffer: raw).oriented(.right)
        let w = Int(image.extent.width)
        let h = Int(image.extent.height)
        var out: CVPixelBuffer?
        let attrs = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
            as CFDictionary
        CVPixelBufferCreate(kCFAllocatorDefault, w, h, kCVPixelFormatType_32BGRA,
                            attrs, &out)
        guard let out else { return nil }
        Self.ciContext.render(image, to: out)
        return out
    }

    /// Portrait LiDAR depth + confidence, or nil when unavailable. ARKit
    /// delivers 256x192 landscape DepthFloat32 aligned with capturedImage;
    /// a manual CPU transpose matching .oriented(.right) (~49k floats,
    /// sub-millisecond) avoids fragile float-depth CoreImage rendering.
    /// Confidence bytes are ARConfidenceLevel raw values (0/1/2); samplers
    /// should treat < medium (1) as invalid.
    func latestPortraitDepth() -> PortraitDepth? {
        frameLock.lock()
        let depth = latestDepthMap
        let conf = latestDepthConfidence
        frameLock.unlock()
        guard let depth else { return nil }

        CVPixelBufferLockBaseAddress(depth, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(depth, .readOnly) }
        let sw = CVPixelBufferGetWidth(depth)   // 256 (landscape)
        let sh = CVPixelBufferGetHeight(depth)  // 192
        guard let base = CVPixelBufferGetBaseAddress(depth) else { return nil }
        let rowFloats = CVPixelBufferGetBytesPerRow(depth) / MemoryLayout<Float32>.size
        let src = base.assumingMemoryBound(to: Float32.self)

        // 90-degree clockwise rotation, matching .oriented(.right) on the
        // color frame: dst(x, y) = src(sx: y, sy: dw - 1 - x), where the
        // portrait output is dw x dh = sh x sw. (Verified against the
        // corners: src top-left -> dst top-right; src bottom-left -> dst
        // top-left. Field checklist re-verifies alignment on device.)
        let dw = sh
        let dh = sw
        var outDepth = [Float](repeating: 0, count: dw * dh)
        for y in 0..<dh {
            for x in 0..<dw {
                outDepth[y * dw + x] = src[(dw - 1 - x) * rowFloats + y]
            }
        }

        var outConf: [UInt8]? = nil
        if let conf {
            CVPixelBufferLockBaseAddress(conf, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(conf, .readOnly) }
            if let cbase = CVPixelBufferGetBaseAddress(conf) {
                let crow = CVPixelBufferGetBytesPerRow(conf)
                let csrc = cbase.assumingMemoryBound(to: UInt8.self)
                var arr = [UInt8](repeating: 0, count: dw * dh)
                for y in 0..<dh {
                    for x in 0..<dw {
                        arr[y * dw + x] = csrc[(dw - 1 - x) * crow + y]
                    }
                }
                outConf = arr
            }
        }
        return PortraitDepth(depth: outDepth, confidence: outConf, width: dw, height: dh)
    }

    /// Depth-only session: ARKit camera + LiDAR sceneDepth, NO GARSession.
    /// Serves the unified-frame consumers exactly like the full mode.
    func startCameraOnly() {
        guard !running else { return }
        let ar = ARSession()
        ar.delegate = self
        arSession = ar
        garSession = nil
        cameraOnly = true
        running = true
        pausedForCamera = false
        runARConfiguration()
    }

    /// True when this tracker only exists for depth (safe for PathScout to
    /// tear down on scan stop).
    var isCameraOnly: Bool { running && cameraOnly }

    func start(apiKey: String) throws {
        if running {
            // Upgrade an existing camera-only session in place: attach the
            // GARSession without restarting the camera.
            if garSession == nil {
                let gar = try GARSession(apiKey: apiKey, bundleIdentifier: nil)
                let config = GARSessionConfiguration()
                config.geospatialMode = .enabled
                var configError: NSError?
                gar.setConfiguration(config, error: &configError)
                if let configError { throw configError }
                garSession = gar
                cameraOnly = false
            }
            return
        }
        let gar = try GARSession(apiKey: apiKey, bundleIdentifier: nil)
        let config = GARSessionConfiguration()
        config.geospatialMode = .enabled
        var configError: NSError?
        gar.setConfiguration(config, error: &configError)
        if let configError { throw configError }
        garSession = gar

        let ar = ARSession()
        ar.delegate = self
        arSession = ar
        running = true
        pausedForCamera = false
        runARConfiguration()
    }

    /// VPS toggle off. If depth still needs the camera (setting on, scan
    /// loop consuming), downgrade to camera-only instead of stopping.
    func stopVps() {
        if wantSceneDepth && scanConsumerActive && Self.lidarSupported {
            garSession = nil
            cameraOnly = true
            return
        }
        stop()
    }

    func stop() {
        running = false
        cameraOnly = false
        arSession?.pause()
        arSession = nil
        garSession = nil
        frameLock.lock()
        latestPixelBuffer = nil
        latestDepthMap = nil
        latestDepthConfidence = nil
        frameLock.unlock()
    }

    func pause() {
        guard running, !pausedForCamera else { return }
        pausedForCamera = true
        arSession?.pause()
        frameLock.lock()
        latestPixelBuffer = nil
        latestDepthMap = nil
        latestDepthConfidence = nil
        frameLock.unlock()
    }

    func resume() {
        guard running, pausedForCamera else { return }
        pausedForCamera = false
        runARConfiguration()
    }

    private func runARConfiguration() {
        let config = ARWorldTrackingConfiguration()
        config.worldAlignment = .gravity
        // No plane detection / scene reconstruction — position only, cheap.
        // LiDAR scene depth is the one opt-in extra: frameSemantics is
        // orthogonal to GAR's consumption of capturedImage.
        if wantSceneDepth, let semantics = Self.sceneDepthSemantics {
            config.frameSemantics.insert(semantics)
        }
        arSession?.run(config)
    }

    func checkVps(
        apiKey: String,
        coordinate: CLLocationCoordinate2D,
        completion: @escaping (Bool) -> Void
    ) {
        // Reuse the live session when present; else a throwaway one (the
        // availability check needs no camera).
        let session: GARSession
        if let garSession {
            session = garSession
        } else if let temp = try? GARSession(apiKey: apiKey, bundleIdentifier: nil) {
            session = temp
        } else {
            completion(false)
            return
        }
        session.checkVPSAvailability(coordinate: coordinate) { availability in
            completion(availability == .available)
        }
    }

    // MARK: ARSessionDelegate

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        guard running, !pausedForCamera else { return }
        frameLock.lock()
        latestPixelBuffer = frame.capturedImage
        let sceneDepth = frame.smoothedSceneDepth ?? frame.sceneDepth
        latestDepthMap = sceneDepth?.depthMap
        latestDepthConfidence = sceneDepth?.confidenceMap
        frameLock.unlock()
        guard let garSession else { return }
        guard let garFrame = try? garSession.update(frame) else { return }
        guard let earth = garFrame.earth,
              earth.earthState == .enabled,
              earth.trackingState == .tracking,
              let t = earth.cameraGeospatialTransform
        else { return }

        let now = CFAbsoluteTimeGetCurrent()
        guard now - lastFixAt >= minFixIntervalS else { return }
        lastFixAt = now

        let fix: [String: Any] = [
            "lat": t.coordinate.latitude,
            "lon": t.coordinate.longitude,
            "headingDeg": t.heading,
            "horizontalAccuracyM": t.horizontalAccuracy,
            "headingAccuracyDeg": t.headingAccuracy,
        ]
        DispatchQueue.main.async { [weak self] in
            self?.onFix?(fix)
        }
    }
}
