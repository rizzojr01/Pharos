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
//  Camera ownership: ARKit and PathScout's AVCaptureSession cannot share
//  the camera, so JS pauses this session while the PathScout camera is up
//  (lift-to-scan) and resumes it on lower — VPS and segmentation
//  time-share the camera rather than fighting over it.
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

    private let tracker = GeoFixTracker()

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
        tracker.stop()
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

// MARK: - Tracker (ARSession + GARSession)

final class GeoFixTracker: NSObject, ARSessionDelegate {

    /// Emitted at most once per `minFixIntervalS` while Earth tracking.
    var onFix: (([String: Any]) -> Void)?

    private var arSession: ARSession?
    private var garSession: GARSession?
    private var running = false
    private var pausedForCamera = false
    private var lastFixAt: CFAbsoluteTime = 0
    private let minFixIntervalS: CFAbsoluteTime = 1.0

    func start(apiKey: String) throws {
        guard !running else { return }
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

    func stop() {
        running = false
        arSession?.pause()
        arSession = nil
        garSession = nil
    }

    func pause() {
        guard running, !pausedForCamera else { return }
        pausedForCamera = true
        arSession?.pause()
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
        guard running, !pausedForCamera, let garSession else { return }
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
