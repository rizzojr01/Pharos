//
// PathScout.swift
//
// Capacitor plugin that owns the rear camera and the Core ML curb /
// sidewalk segmentation model. When the JS side calls `scan()` we grab
// the most recent camera frame, run inference, and return a single
// guidance dict the JS side hands to `announce()`.
//
// Why a custom plugin (instead of e.g. @capacitor-community/camera-preview):
//   - Need raw CVPixelBuffer access for Vision/Core ML.
//   - Need to do the YOLOv8/v11-seg mask decode + open-path grid
//     analysis on-device (it's all in this file, ported from
//     `open_path.py` in the repo root). Returning the raw 8400-anchor
//     detection tensor to JS would be much slower.
//   - The capture session is intentionally headless: blind users get
//     audio cues, not a viewfinder.
//
// Model spec (see convert_to_coreml.py). Both engines run the SAME model
// and emit the SAME two tensors, so all post-processing is shared:
//   detection  : Float32 [1, 40, 8400]     -- 4 bbox + 4 class + 32 mask coef
//   prototypes : Float32 [1, 32, 160, 160] -- mask prototypes
// We identify the two outputs by shape (not name), because coremltools
// auto-generates `var_NNNN` names that change every export.
//
// Two interchangeable inference engines, picked per-scan via `engine`:
//   .coreml : Vision + Core ML (PathScout.mlpackage -> .mlmodelc). Vision
//             handles letterbox/scale/colour; runs on ANE/GPU/CPU.
//   .onnx   : native ONNX Runtime (PathScout.onnx), CPU provider. We do the
//             letterbox + RGB/255 + NCHW packing ourselves (the portable
//             path we also hand to Android). Each scan returns `engine` and
//             `latencyMs` so the two can be compared head-to-head.
//

import AVFoundation
import Accelerate
import Capacitor
import CoreImage
import CoreML
import CoreMotion
import CoreVideo
import Foundation
import MediaPlayer
import UIKit
import Vision
import onnxruntime_objc

// MARK: - Bridge view controller (registers this app-local plugin)
//
// Capacitor 7 only auto-registers plugins that ship as npm packages -- it
// reads capacitor.config.json's `packageClassList` and instantiates those.
// A plugin defined directly in the app target is never in that list, so it
// is never registered and every JS call rejects with "not implemented",
// which surfaces as Path Scout being permanently "unavailable". The fix is
// to register it by hand in a CAPBridgeViewController subclass; the single
// scene in Main.storyboard points at this class instead of the stock one.
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        NSLog("[PathScout] registering plugin instance")
        bridge?.registerPluginInstance(PathScoutPlugin())
        bridge?.registerPluginInstance(GeoFixPlugin())
        bridge?.registerPluginInstance(MetaGlassesPlugin())
        bridge?.registerPluginInstance(BackgroundLocationPlugin())
        bridge?.registerPluginInstance(NativeSpeechPlugin())
        bridge?.registerPluginInstance(BeaconAudioPlugin())
    }
}

// MARK: - Capacitor plugin shell

@objc(PathScoutPlugin)
public class PathScoutPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PathScoutPlugin"
    public let jsName = "PathScout"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop",        returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scan",        returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "describeAvailability",   returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "downloadDescriberModel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setDescriberModel",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "describeScene",          returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "depthAvailability",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "downloadDepthModel",     returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setDepthEnabled",        returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteDepthModel",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolumeTrigger",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pedometerAvailability",  returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startPedometer",         returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopPedometer",          returnType: CAPPluginReturnPromise),
    ]

    private let scanner = PathScoutScanner()
    private let describer = SceneDescriber()
    private var memoryWarningObserver: NSObjectProtocol?

    override public func load() {
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil, queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            Task { await self.describer.unload() }
            // Depth reloads lazily on the next enabled scan; cheap to drop.
            self.scanner.depthEstimator.unload()
        }
    }

    // MARK: Depth (YOLO26-depth + LiDAR)

    @objc func depthAvailability(_ call: CAPPluginCall) {
        call.resolve([
            "supported": true,
            "lidar": GeoFixTracker.shared.lidarDepthAvailable,
            "lidarCapable": GeoFixTracker.lidarSupported,
            "downloaded": Dictionary(uniqueKeysWithValues:
                DepthModelVariant.allCases.map { ($0.rawValue, DepthEstimator.isDownloaded($0)) }),
            "variant": scanner.depthEstimator.currentVariant?.rawValue ?? "",
        ])
    }

    @objc func downloadDepthModel(_ call: CAPPluginCall) {
        guard let variant = DepthModelVariant(rawValue: call.getString("variant") ?? "") else {
            call.reject("variant must be \"nano\" or \"small\"")
            return
        }
        call.keepAlive = true
        let estimator = scanner.depthEstimator
        Task { [weak self] in
            do {
                try await estimator.download(variant) { [weak self] f in
                    self?.notifyListeners("depthDownloadProgress", data: [
                        "variant": variant.rawValue,
                        "progress": f,
                    ])
                }
                call.resolve(["done": true])
            } catch {
                call.reject(error.localizedDescription)
            }
            if let call = call.callbackId, let bridge = self?.bridge {
                bridge.releaseCall(withID: call)
            }
        }
    }

    /// Enable/disable depth: loads the chosen NN variant (eagerly, off the
    /// scan path so the first depth scan isn't slow) and flips the LiDAR
    /// frameSemantics on the shared AR session when it is running.
    @objc func setDepthEnabled(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        let estimator = scanner.depthEstimator
        if !enabled {
            estimator.unload()
            GeoFixTracker.shared.wantSceneDepth = false
            // If a camera-only LiDAR session exists purely for depth, hand
            // the camera back to the scanner's own capture session.
            if GeoFixTracker.shared.isCameraOnly {
                GeoFixTracker.shared.stop()
                if GeoFixTracker.shared.scanConsumerActive {
                    usingSharedFrames = false
                    scanner.start { _ in }
                }
            }
            call.resolve(["enabled": false])
            return
        }
        // Source selection, so LiDAR phones can force the NN models for
        // A/B comparison: "lidar" uses scene depth (no NN loaded); "nn"
        // forces the chosen CoreML variant and SUPPRESSES LiDAR even when
        // a session could provide it. Default: lidar when capable.
        let source = call.getString("source")
            ?? (GeoFixTracker.lidarSupported ? "lidar" : "nn")

        if source == "lidar" {
            guard GeoFixTracker.lidarSupported else {
                call.reject("This device has no LiDAR scanner.")
                return
            }
            estimator.unload()
            GeoFixTracker.shared.wantSceneDepth = true
            // LIVE HANDOFF (field bug: enabling Depth after the scan camera
            // was already running never engaged LiDAR): swap the camera to
            // a camera-only AR session right now if the scan loop is active
            // on the scanner's own capture session.
            if GeoFixTracker.shared.scanConsumerActive,
               !GeoFixTracker.shared.isProvidingFrames {
                scanner.stop()
                GeoFixTracker.shared.startCameraOnly()
                usingSharedFrames = true
            }
            call.resolve(["enabled": true, "source": "lidar"])
            return
        }

        guard let variant = DepthModelVariant(rawValue: call.getString("variant") ?? "") else {
            call.reject("variant must be \"nano\" or \"small\"")
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            do {
                try estimator.load(variant)
                // Forced-NN: turn LiDAR semantics off so buildGuidance's
                // source priority falls through to the NN, and hand the
                // camera back to the scanner if a session existed only
                // for depth.
                GeoFixTracker.shared.wantSceneDepth = false
                DispatchQueue.main.async {
                    guard let self else { return }
                    if GeoFixTracker.shared.isCameraOnly {
                        GeoFixTracker.shared.stop()
                        if GeoFixTracker.shared.scanConsumerActive {
                            self.usingSharedFrames = false
                            self.scanner.start { _ in }
                        }
                    }
                }
                call.resolve(["enabled": true, "source": "nn", "variant": variant.rawValue])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func deleteDepthModel(_ call: CAPPluginCall) {
        guard let variant = DepthModelVariant(rawValue: call.getString("variant") ?? "") else {
            call.reject("variant must be \"nano\" or \"small\"")
            return
        }
        if scanner.depthEstimator.currentVariant == variant {
            scanner.depthEstimator.unload()
        }
        DepthEstimator.delete(variant)
        call.resolve()
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        call.resolve([
            "available": scanner.modelAvailable,
            "modelPath": scanner.modelURL?.lastPathComponent ?? "",
            "engines": [
                "coreml": scanner.coremlAvailable,
                "onnx":   scanner.onnxAvailable,
            ],
        ])
    }

    /// True when the GeoFix ARSession owns the camera and serves frames
    /// (unified session, VPS toggle on). Decided at start() time so a
    /// mid-scan VPS toggle can't strand the scan without a frame source.
    private var usingSharedFrames = false

    /// True when Meta glasses supply the frames (glasses mode on at
    /// start() time). Decided BEFORE any phone camera bootstrap so no
    /// AVCapture/AR session ever starts while the glasses stream owns the
    /// scan; mode changes mid-scan take effect on the next start() (the
    /// JS side restarts the scan camera when the toggle flips).
    private var usingGlassesFrames = false

    /// Repeating "scanTick" bridge events while a scan session is live.
    /// The JS scan loop self-schedules with setTimeout, which WebKit
    /// freezes whenever the page is hidden (screen locked, app
    /// backgrounded) — the glasses kept streaming but scans and their
    /// obstacle/depth callouts silently stopped. A native timer's
    /// notifyListeners() wakes the webview the same way background
    /// location fixes do, so the loop keeps running with the screen off.
    private var scanTicker: DispatchSourceTimer?

    private func setScanTicker(intervalMs: Int?) {
        DispatchQueue.main.async { [self] in
            scanTicker?.cancel()
            scanTicker = nil
            guard let intervalMs, intervalMs > 0 else { return }
            let t = DispatchSource.makeTimerSource(queue: .main)
            t.schedule(deadline: .now() + .milliseconds(intervalMs),
                       repeating: .milliseconds(intervalMs))
            t.setEventHandler { [weak self] in
                self?.notifyListeners("scanTick", data: [:])
            }
            t.resume()
            scanTicker = t
        }
    }

    @objc func start(_ call: CAPPluginCall) {
        // Pocketed-phone navigation: never let the screen lock mid-trip —
        // a locked screen suspends the webview scan loop.
        DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = true }
        setScanTicker(intervalMs: max(250, call.getInt("tickMs") ?? 2000))
        // Glasses mode: frames arrive from the Meta glasses stream, so no
        // phone camera at all — skip the camera-only AR bootstrap AND the
        // scanner's own AVCaptureSession.
        if GlassesFrameSource.shared.glassesModeEnabled {
            usingGlassesFrames = true
            usingSharedFrames = false
            GlassesFrameSource.shared.setStreamActive(true)
            call.resolve()
            return
        }
        usingGlassesFrames = false
        // LiDAR depth decoupled from VPS: if Depth is enabled on a LiDAR
        // device and no shared AR session is running, start one in
        // camera-only mode (no ARCore, no key) so depth comes from LiDAR
        // instead of the NN even with Precise fix off.
        if !GeoFixTracker.shared.isProvidingFrames,
           GeoFixTracker.shared.wantSceneDepth,
           GeoFixTracker.lidarSupported {
            GeoFixTracker.shared.startCameraOnly()
        }
        GeoFixTracker.shared.scanConsumerActive = true
        if GeoFixTracker.shared.isProvidingFrames {
            // Unified session: the AR camera is already running and
            // serving frames — starting AVCapture would steal it and
            // break VPS localization mid-lift.
            usingSharedFrames = true
            call.resolve()
            return
        }
        usingSharedFrames = false
        scanner.start { err in
            if let err = err { call.reject(err.localizedDescription) }
            else { call.resolve() }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = false }
        setScanTicker(intervalMs: nil)
        GlassesFrameSource.shared.setStreamActive(false)
        usingGlassesFrames = false
        GeoFixTracker.shared.scanConsumerActive = false
        if GeoFixTracker.shared.isCameraOnly {
            GeoFixTracker.shared.stop()
        }
        usingSharedFrames = false
        scanner.stop()
        // Camera lowered: free the VLM weights unless a describe comes
        // back soon (JS just calls describeScene again, which reloads
        // from disk).
        Task { await describer.unload() }
        call.resolve()
    }

    // MARK: - Pedometer (steps fallback for GPS gaps)

    /// CMPedometer walked-distance stream for the steps-fallback fusion
    /// (lib/pedometer.ts). Distance comes from the motion coprocessor's
    /// step models — battery-negligible, works pocketed and screen-locked.
    private let pedometer = CMPedometer()

    @objc func pedometerAvailability(_ call: CAPPluginCall) {
        call.resolve([
            "available": CMPedometer.isDistanceAvailable()
                && CMPedometer.authorizationStatus() != .denied,
        ])
    }

    @objc func startPedometer(_ call: CAPPluginCall) {
        guard CMPedometer.isDistanceAvailable() else {
            call.reject("Step distance is not available on this device.")
            return
        }
        // startUpdates triggers the Motion & Fitness permission prompt on
        // first use (NSMotionUsageDescription).
        pedometer.startUpdates(from: Date()) { [weak self] data, error in
            guard error == nil, let data, let dist = data.distance else { return }
            self?.notifyListeners("pedometerUpdate", data: [
                "totalM": dist.doubleValue,
                "atMs": Date().timeIntervalSince1970 * 1000,
            ])
        }
        call.resolve()
    }

    @objc func stopPedometer(_ call: CAPPluginCall) {
        pedometer.stopUpdates()
        call.resolve()
    }

    // MARK: - Volume-button describe trigger

    /// Physical gesture for the pocketed phone: any hardware volume press
    /// (up or down) fires a "volumeTrigger" event, which JS routes to the
    /// same handler as the Describe button. The system volume itself is
    /// restored to a clamped baseline right after each press so loudness
    /// never drifts and presses at the volume limits keep registering.
    private var volumeObservation: NSKeyValueObservation?
    private var volumeBaseline: Float = 0.5
    private var volumeResetPending = false
    private var lastVolumeTriggerAt: CFAbsoluteTime = 0
    private var volumeView: MPVolumeView?

    @objc func setVolumeTrigger(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        DispatchQueue.main.async {
            if enabled { self.startVolumeTrigger() } else { self.stopVolumeTrigger() }
            call.resolve(["enabled": enabled])
        }
    }

    private func startVolumeTrigger() {
        guard volumeObservation == nil else { return }
        // A (hidden, off-screen) MPVolumeView in the hierarchy is what
        // makes programmatic volume writes possible AND suppresses the
        // system volume HUD while the trigger is armed.
        let vv = MPVolumeView(frame: CGRect(x: -2000, y: -2000, width: 1, height: 1))
        vv.alpha = 0.0001
        bridge?.viewController?.view.addSubview(vv)
        volumeView = vv

        let session = AVAudioSession.sharedInstance()
        volumeBaseline = min(max(session.outputVolume, 0.1), 0.9)
        // Pull the volume off the rails now so the first press in either
        // direction produces a change event.
        if abs(session.outputVolume - volumeBaseline) > 0.001 {
            volumeResetPending = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                guard let self else { return }
                self.setSystemVolume(self.volumeBaseline)
            }
        }
        volumeObservation = session.observe(\.outputVolume, options: [.new]) { [weak self] _, change in
            guard let self, let v = change.newValue else { return }
            DispatchQueue.main.async { self.handleVolumeChange(v) }
        }
    }

    private func stopVolumeTrigger() {
        volumeObservation?.invalidate()
        volumeObservation = nil
        volumeView?.removeFromSuperview()
        volumeView = nil
        volumeResetPending = false
    }

    private func handleVolumeChange(_ v: Float) {
        if volumeResetPending {
            // Our own programmatic restore echoing back — not a press.
            if abs(v - volumeBaseline) < 0.02 { volumeResetPending = false }
            return
        }
        let now = CFAbsoluteTimeGetCurrent()
        if now - lastVolumeTriggerAt > 1.2 {
            lastVolumeTriggerAt = now
            notifyListeners("volumeTrigger", data: [:])
        }
        volumeResetPending = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self else { return }
            self.setSystemVolume(self.volumeBaseline)
        }
    }

    private func setSystemVolume(_ value: Float) {
        guard let slider = volumeView?.subviews.compactMap({ $0 as? UISlider }).first else {
            // No slider (OS change): triggers still work until the volume
            // hits a limit; just stop pretending a reset is in flight.
            volumeResetPending = false
            return
        }
        slider.value = value
    }

    /// Frame for the current scan/describe: the glasses stream when
    /// glasses mode owns the scan, else the shared AR frame when the
    /// unified session owns the camera, else PathScout's own capture.
    private func currentFrame() -> CVPixelBuffer? {
        if usingGlassesFrames {
            // Refuse a frozen frame: guiding a blind walker from a stale
            // image is worse than saying nothing. (The supervisor notices
            // the same staleness within ~10 s and rebuilds the stream.)
            if let age = GlassesFrameSource.shared.frameAgeS, age > 5 {
                NSLog("[PathScout] glasses frame is %.1f s old — refusing scan", age)
                return nil
            }
            return GlassesFrameSource.shared.latestPortraitBGRAFrame()
        }
        return usingSharedFrames
            ? GeoFixTracker.shared.latestPortraitBGRAFrame()
            : scanner.latestFrame()
    }

    // MARK: - Scene description (SmolVLM2 via MLX; see SceneDescriber.swift)

    @objc func describeAvailability(_ call: CAPPluginCall) {
        Task {
            let active = await describer.activeKind
            var models: [String: Any] = [:]
            for kind in DescriberModelKind.allCases {
                models[kind.rawValue] = [
                    "downloaded": SceneDescriber.isDownloaded(kind),
                    "memoryOK": SceneDescriber.memoryOK(kind),
                    "sizeLabel": kind.spec.sizeLabel,
                ]
            }
            call.resolve([
                "available": true,  // iOS 17+ guaranteed by the deployment target
                "active": active.rawValue,
                // Legacy shape (pre-multi-model callers): the ACTIVE model.
                "downloaded": SceneDescriber.isDownloaded(active),
                "memoryOK": SceneDescriber.memoryOK(active),
                "models": models,
            ])
        }
    }

    @objc func downloadDescriberModel(_ call: CAPPluginCall) {
        let kind = DescriberModelKind(rawValue: call.getString("model") ?? "")
        call.keepAlive = true
        Task {
            do {
                let target: DescriberModelKind
                if let kind {
                    target = kind
                } else {
                    target = await describer.activeKind
                }
                try await describer.download(target) { [weak self] frac in
                    self?.notifyListeners(
                        "describerDownloadProgress",
                        data: ["progress": frac, "model": target.rawValue])
                }
                call.resolve(["downloaded": true])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func setDescriberModel(_ call: CAPPluginCall) {
        guard let kind = DescriberModelKind(rawValue: call.getString("model") ?? "") else {
            call.reject("model must be \"smolvlm2\" or \"fastvlm05b\"")
            return
        }
        Task {
            await describer.setModel(kind)
            call.resolve(["active": kind.rawValue])
        }
    }

    @objc func describeScene(_ call: CAPPluginCall) {
        guard let frame = currentFrame() else {
            call.reject(PathScoutError.noFrameAvailable.localizedDescription)
            return
        }
        scanner.describeInFlight = true
        Task {
            defer { scanner.describeInFlight = false }
            do {
                let (text, ms, model) = try await describer.describe(frame)
                call.resolve(["description": text, "latencyMs": ms, "model": model])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func scan(_ call: CAPPluginCall) {
        scanner.wantPreview = call.getBool("preview") ?? false
        // "coreml" (default) runs the model through Vision/Core ML; "onnx"
        // runs the identical model through native ONNX Runtime. Both feed the
        // exact same post-processing, so only inference + the latency differ.
        let engine = PathScoutEngine(rawValue: call.getString("engine") ?? "coreml") ?? .coreml
        var external: CVPixelBuffer? = nil
        if usingSharedFrames || usingGlassesFrames {
            guard let frame = currentFrame() else {
                call.reject(PathScoutError.noFrameAvailable.localizedDescription)
                return
            }
            external = frame
        }
        scanner.scanOnce(
            engine: engine,
            externalFrame: external,
            depth: call.getBool("depth") ?? false
        ) { result in
            switch result {
            case .success(let dict): call.resolve(dict)
            case .failure(let err):  call.reject(err.localizedDescription)
            }
        }
    }
}

// MARK: - Engine

/// Which inference runtime to use for a given scan. Both run the same
/// YOLOv8-seg model and feed the identical post-processing; only the
/// inference call (and the latency it reports) differs.
enum PathScoutEngine: String {
    case coreml   // Vision + Core ML (.mlpackage -> .mlmodelc)
    case onnx     // native ONNX Runtime (PathScout.onnx), CPU provider
}

// MARK: - Errors

enum PathScoutError: LocalizedError {
    case modelMissing
    case engineUnavailable(String)
    case modelLoadFailed(String)
    case cameraDenied
    case cameraUnavailable
    case captureSetupFailed(String)
    case noFrameAvailable
    case inferenceFailed(String)
    case preprocessFailed
    case malformedOutput

    var errorDescription: String? {
        switch self {
        case .modelMissing:               return "PathScout model not bundled. Did you drag PathScout.mlpackage / PathScout.onnx into Xcode?"
        case .engineUnavailable(let m):   return "Requested engine unavailable: \(m)"
        case .modelLoadFailed(let m):     return "Model load failed: \(m)"
        case .cameraDenied:               return "Camera permission denied."
        case .cameraUnavailable:          return "No rear camera available."
        case .captureSetupFailed(let m):  return "Camera setup failed: \(m)"
        case .noFrameAvailable:           return "No camera frame yet. Wait ~500ms after start()."
        case .inferenceFailed(let m):     return "Inference failed: \(m)"
        case .preprocessFailed:           return "Failed to letterbox the camera frame for ONNX input."
        case .malformedOutput:            return "Model output didn't match expected shape (1x40x8400 + 1x32x160x160)."
        }
    }
}

// MARK: - Scanner (camera + model + post-processing)

final class PathScoutScanner: NSObject {

    // Class order matches the python training set:
    //   0 = curb_down  (a step going DOWN from where you stand)
    //   1 = curb_up    (a step going UP)
    //   2 = road       (street / vehicle surface)
    //   3 = sidewalk   (the path)
    static let classNames = ["curb_down", "curb_up", "road", "sidewalk"]
    static let classCount = 4
    static let maskProtoChannels = 32
    static let detectionChannels = classCount + 4 + maskProtoChannels   // = 40
    static let modelInputSize: CGFloat = 640
    static let maskProtoSize = 160
    static let anchorCount = 8400
    static let confidenceThreshold: Float = 0.40
    static let nmsIouThreshold: Float = 0.50
    static let maskBinaryThreshold: Float = 0.50

    // 3x7 grid open-path analysis (ported from open_path.py
    // OpenPathAnalyzer). Decision area is the centre 2x5; the outer
    // margin gives every decision cell 4-neighbours for the smoothed
    // "adjusted score" so the recommendation doesn't whiplash from a
    // single-cell mask hole.
    static let gridRows = 3
    static let gridCols = 7
    static let decisionRows = 2
    static let decisionCols = 5
    static let decisionStartRow = 1
    static let decisionStartCol = 1

    // Camera session ----------------------------------------------------

    private let cameraQueue = DispatchQueue(label: "PathScout.camera")
    private let inferenceQueue = DispatchQueue(label: "PathScout.inference", qos: .userInitiated)
    private var session: AVCaptureSession?
    private var videoOutput: AVCaptureVideoDataOutput?
    private let frameLock = NSLock()
    private var latestPixelBuffer: CVPixelBuffer?

    // Model -------------------------------------------------------------

    // `modelAvailable` is true if *either* engine loaded; the per-engine
    // flags let the JS toggle disable an engine that didn't bundle.
    var modelAvailable: Bool { coremlAvailable || onnxAvailable }
    private(set) var coremlAvailable: Bool = false
    private(set) var onnxAvailable: Bool = false
    private(set) var modelURL: URL?
    private var visionModel: VNCoreMLModel?
    private var ortEnv: ORTEnv?
    private var ortSession: ORTSession?

    // Debug preview: when true, scanOnce also composites a segmentation
    // overlay JPEG (see composePreview) into the result dict so the JS side
    // can show a live validation view. Off by default; only set per-call.
    var wantPreview: Bool = false
    private static let ciContext = CIContext(options: nil)

    override init() {
        super.init()
        loadCoreMLIfAvailable()
        loadONNXIfAvailable()
        if !modelAvailable {
            NSLog("[PathScout] no model found in bundle (looked for PathScout.mlmodelc / .mlpackage / PathScout.onnx)")
        }
    }

    private func loadCoreMLIfAvailable() {
        // Xcode compiles a .mlpackage into a .mlmodelc directory inside
        // the app bundle at build time. We look for either, in that order.
        let candidates = ["PathScout.mlmodelc", "PathScout.mlpackage"]
        for name in candidates {
            let base = (name as NSString).deletingPathExtension
            let ext  = (name as NSString).pathExtension
            if let url = Bundle.main.url(forResource: base, withExtension: ext) {
                modelURL = url
                do {
                    let cfg = MLModelConfiguration()
                    cfg.computeUnits = .all    // Neural Engine when available, else GPU, else CPU
                    let mlmodel = try MLModel(contentsOf: url, configuration: cfg)
                    visionModel = try VNCoreMLModel(for: mlmodel)
                    coremlAvailable = true
                    NSLog("[PathScout] Core ML model loaded from \(url.lastPathComponent)")
                    return
                } catch {
                    NSLog("[PathScout] Failed to load Core ML model at \(url.path): \(error)")
                }
            }
        }
        coremlAvailable = false
    }

    private func loadONNXIfAvailable() {
        guard let url = Bundle.main.url(forResource: "PathScout", withExtension: "onnx") else {
            onnxAvailable = false
            return
        }
        do {
            // CPU provider on purpose: this is the portable runtime we also
            // ship to Android, so the latency we report is apples-to-apples
            // with that path rather than secretly re-routing through Core ML.
            let env = try ORTEnv(loggingLevel: ORTLoggingLevel.warning)
            let opts = try ORTSessionOptions()
            try opts.setGraphOptimizationLevel(.all)
            let session = try ORTSession(env: env, modelPath: url.path, sessionOptions: opts)
            ortEnv = env
            ortSession = session
            if modelURL == nil { modelURL = url }
            onnxAvailable = true
            NSLog("[PathScout] ONNX model loaded from \(url.lastPathComponent)")
        } catch {
            onnxAvailable = false
            NSLog("[PathScout] Failed to load ONNX model at \(url.path): \(error)")
        }
    }

    // MARK: - Public lifecycle

    func start(completion: @escaping (Error?) -> Void) {
        if !modelAvailable { completion(PathScoutError.modelMissing); return }

        // Permission ----------------------------------------------------
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        switch status {
        case .authorized:
            cameraQueue.async { [weak self] in self?.setupSession(completion: completion) }
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                guard granted else { completion(PathScoutError.cameraDenied); return }
                self?.cameraQueue.async { self?.setupSession(completion: completion) }
            }
        default:
            completion(PathScoutError.cameraDenied)
        }
    }

    func stop() {
        cameraQueue.async { [weak self] in
            guard let self = self else { return }
            if let s = self.session, s.isRunning { s.stopRunning() }
            self.session = nil
            self.videoOutput = nil
            self.frameLock.lock()
            self.latestPixelBuffer = nil
            self.frameLock.unlock()
        }
    }

    /// Latest portrait-corrected camera frame, for consumers other than the
    /// segmentation scan (the scene describer reuses this session rather
    /// than opening a second AVCaptureSession).
    func latestFrame() -> CVPixelBuffer? {
        frameLock.lock()
        defer { frameLock.unlock() }
        return latestPixelBuffer
    }

    /// While a scene description runs, segmentation scans are skipped:
    /// VLM + YOLO concurrently is the memory/thermal worst case, and the
    /// spoken description must not be talked over by guidance.
    var describeInFlight = false

    /// Metric depth companion (YOLO26-depth via Core ML), loaded only while
    /// the depth setting is on. Inference runs inline in buildGuidance on
    /// inferenceQueue, on the same pixel buffer as the segmentation scan.
    let depthEstimator = DepthEstimator()
    /// Whether THIS scan should run NN depth (guidance scans yes, 300 ms
    /// preview polls no — see the `depth` scan option). Written on
    /// inferenceQueue right before buildGuidance; scans are serialized.
    var depthRequested = false

    private func setupSession(completion: @escaping (Error?) -> Void) {
        if session != nil { completion(nil); return }   // already running
        let session = AVCaptureSession()
        session.beginConfiguration()
        session.sessionPreset = .vga640x480   // model wants 640x640; 480p is plenty and cheap

        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera,
                                                   for: .video, position: .back) else {
            completion(PathScoutError.cameraUnavailable); return
        }
        do {
            let input = try AVCaptureDeviceInput(device: device)
            guard session.canAddInput(input) else {
                completion(PathScoutError.captureSetupFailed("can't add input")); return
            }
            session.addInput(input)
        } catch {
            completion(PathScoutError.captureSetupFailed(error.localizedDescription)); return
        }

        let output = AVCaptureVideoDataOutput()
        output.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA)
        ]
        output.alwaysDiscardsLateVideoFrames = true
        output.setSampleBufferDelegate(self, queue: cameraQueue)
        guard session.canAddOutput(output) else {
            completion(PathScoutError.captureSetupFailed("can't add output")); return
        }
        session.addOutput(output)

        // Force portrait so "up" in the buffer == "up" in the world.
        if let conn = output.connection(with: .video) {
            if conn.isVideoOrientationSupported { conn.videoOrientation = .portrait }
            if conn.isVideoMirroringSupported { conn.isVideoMirrored = false }
        }

        session.commitConfiguration()
        session.startRunning()
        self.session = session
        self.videoOutput = output
        completion(nil)
    }

    // MARK: - Scan

    /// Grab the latest frame and run it through the requested engine. If the
    /// requested engine isn't bundled we fall back to whichever one is, so a
    /// device that only shipped one model still works.
    /// `externalFrame` (unified session): a portrait-BGRA frame supplied
    /// by the GeoFix ARSession instead of this scanner's own capture.
    func scanOnce(engine: PathScoutEngine,
                  externalFrame: CVPixelBuffer? = nil,
                  depth: Bool = false,
                  completion: @escaping (Result<[String: Any], Error>) -> Void) {
        // Empty guidance is silently ignored by the JS loop, so a scan that
        // lands mid-description degrades to a no-op instead of competing
        // with the VLM for memory and speech.
        if describeInFlight {
            completion(.success(["guidance": "", "skipped": true]))
            return
        }
        let resolved: PathScoutEngine
        switch engine {
        case .coreml: resolved = coremlAvailable ? .coreml : .onnx
        case .onnx:   resolved = onnxAvailable ? .onnx : .coreml
        }
        if resolved == .coreml && !coremlAvailable {
            completion(.failure(PathScoutError.engineUnavailable("coreml"))); return
        }
        if resolved == .onnx && !onnxAvailable {
            completion(.failure(PathScoutError.engineUnavailable("onnx"))); return
        }

        var buf = externalFrame
        if buf == nil {
            frameLock.lock()
            buf = latestPixelBuffer
            frameLock.unlock()
        }
        guard let pixelBuffer = buf else {
            completion(.failure(PathScoutError.noFrameAvailable)); return
        }

        inferenceQueue.async { [weak self] in
            guard let self = self else { return }
            self.depthRequested = depth
            switch resolved {
            case .coreml: self.scanCoreML(pixelBuffer: pixelBuffer, completion: completion)
            case .onnx:   self.scanONNX(pixelBuffer: pixelBuffer, completion: completion)
            }
        }
    }

    // ---- Core ML (Vision) inference -------------------------------------

    private func scanCoreML(pixelBuffer: CVPixelBuffer,
                            completion: @escaping (Result<[String: Any], Error>) -> Void) {
        guard let vnModel = visionModel else {
            completion(.failure(PathScoutError.modelMissing)); return
        }
        let t0 = CFAbsoluteTimeGetCurrent()
        var detection: MLMultiArray?
        var prototypes: MLMultiArray?
        var reqError: Error?
        let request = VNCoreMLRequest(model: vnModel) { req, err in
            if let err = err { reqError = err; return }
            guard let observations = req.results as? [VNCoreMLFeatureValueObservation] else { return }
            // Identify the two output tensors by shape (their names are
            // auto-generated by coremltools and vary between exports).
            for obs in observations {
                guard let arr = obs.featureValue.multiArrayValue else { continue }
                let shape = arr.shape.map { $0.intValue }
                if shape.count == 3 && shape[1] == Self.detectionChannels { detection = arr }
                else if shape.count == 4 && shape[1] == Self.maskProtoChannels { prototypes = arr }
            }
        }
        // .scaleFit = letterbox; preserves aspect ratio so left/right
        // distances aren't squashed when the camera is 4:3 vs 1:1.
        request.imageCropAndScaleOption = .scaleFit
        let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer,
                                            orientation: .up,
                                            options: [:])
        do {
            try handler.perform([request])   // synchronous; fills the vars above
        } catch {
            completion(.failure(PathScoutError.inferenceFailed(error.localizedDescription))); return
        }
        if let reqError = reqError {
            completion(.failure(PathScoutError.inferenceFailed(reqError.localizedDescription))); return
        }
        guard let det = detection, let proto = prototypes else {
            completion(.failure(PathScoutError.malformedOutput)); return
        }
        let latencyMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
        // det / proto stay retained for the duration of this call, so the
        // raw float pointers we hand to buildGuidance remain valid.
        var dict = buildGuidance(detection: bindFloatPointer(det),
                                 prototypes: bindFloatPointer(proto),
                                 pixelBuffer: pixelBuffer)
        dict["engine"] = "coreml"
        dict["latencyMs"] = latencyMs
        completion(.success(dict))
    }

    // ---- ONNX Runtime inference -----------------------------------------

    private func scanONNX(pixelBuffer: CVPixelBuffer,
                          completion: @escaping (Result<[String: Any], Error>) -> Void) {
        guard let session = ortSession else {
            completion(.failure(PathScoutError.engineUnavailable("onnx"))); return
        }
        let size = Int(Self.modelInputSize)
        guard var chw = makeLetterboxedCHW(pixelBuffer: pixelBuffer, size: size) else {
            completion(.failure(PathScoutError.preprocessFailed)); return
        }
        do {
            let t0 = CFAbsoluteTimeGetCurrent()
            let data = NSMutableData(bytes: &chw, length: chw.count * MemoryLayout<Float>.stride)
            let shape: [NSNumber] = [1, 3, NSNumber(value: size), NSNumber(value: size)]
            let inputValue = try ORTValue(tensorData: data, elementType: .float, shape: shape)
            let inputName = try session.inputNames().first ?? "images"
            let outNames = try session.outputNames()
            let outputs = try session.run(withInputs: [inputName: inputValue],
                                          outputNames: Set(outNames),
                                          runOptions: nil)
            // Identify outputs by shape, same convention as the Core ML path.
            var detVal: ORTValue?
            var protoVal: ORTValue?
            for (_, v) in outputs {
                let shp = try v.tensorTypeAndShapeInfo().shape.map { $0.intValue }
                if shp.count == 3 && shp[1] == Self.detectionChannels { detVal = v }
                else if shp.count == 4 && shp[1] == Self.maskProtoChannels { protoVal = v }
            }
            guard let detV = detVal, let protoV = protoVal else {
                completion(.failure(PathScoutError.malformedOutput)); return
            }
            let detData = try detV.tensorData() as Data
            let protoData = try protoV.tensorData() as Data
            let latencyMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0

            var dict: [String: Any] = [:]
            detData.withUnsafeBytes { (detRaw: UnsafeRawBufferPointer) in
                protoData.withUnsafeBytes { (protoRaw: UnsafeRawBufferPointer) in
                    guard let detPtr = detRaw.baseAddress?.assumingMemoryBound(to: Float.self),
                          let protoPtr = protoRaw.baseAddress?.assumingMemoryBound(to: Float.self)
                    else { return }
                    dict = self.buildGuidance(detection: detPtr, prototypes: protoPtr,
                                              pixelBuffer: pixelBuffer)
                }
            }
            if dict.isEmpty {
                completion(.failure(PathScoutError.malformedOutput)); return
            }
            dict["engine"] = "onnx"
            dict["latencyMs"] = latencyMs
            completion(.success(dict))
        } catch {
            completion(.failure(PathScoutError.inferenceFailed(error.localizedDescription)))
        }
    }

    // ---- ONNX input preprocessing ---------------------------------------

    /// Letterbox the camera frame into a `size`x`size` RGB tensor in NCHW
    /// order, normalised to 0..1 -- exactly the input the YOLOv8-seg ONNX
    /// export expects. We replicate Vision's `.scaleFit` (aspect-preserving,
    /// centred, black padding) and a vertical flip so row 0 == top of frame,
    /// matching the orientation Core ML receives via `.up`. Both engines then
    /// produce masks in the same coordinate frame and share post-processing.
    private func makeLetterboxedCHW(pixelBuffer: CVPixelBuffer, size: Int) -> [Float]? {
        let w = CVPixelBufferGetWidth(pixelBuffer)
        let h = CVPixelBufferGetHeight(pixelBuffer)
        guard w > 0, h > 0 else { return nil }

        let ci = CIImage(cvPixelBuffer: pixelBuffer)
        guard let cg = Self.ciContext.createCGImage(ci, from: ci.extent) else { return nil }

        let bytesPerRow = size * 4
        var rgba = [UInt8](repeating: 0, count: size * size * 4)
        let space = CGColorSpaceCreateDeviceRGB()
        guard let ctx = rgba.withUnsafeMutableBytes({ raw -> CGContext? in
            CGContext(data: raw.baseAddress, width: size, height: size,
                      bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: space,
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        }) else { return nil }

        ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
        let scale = min(CGFloat(size) / CGFloat(w), CGFloat(size) / CGFloat(h))
        let dw = CGFloat(w) * scale, dh = CGFloat(h) * scale
        let ox = (CGFloat(size) - dw) / 2, oy = (CGFloat(size) - dh) / 2
        ctx.draw(cg, in: CGRect(x: ox, y: oy, width: dw, height: dh))

        // CGContext is bottom-left origin, so rgba row 0 is the bottom of the
        // image; flip vertically while packing CHW so row 0 == top of frame.
        let plane = size * size
        var out = [Float](repeating: 0, count: 3 * plane)
        let inv: Float = 1.0 / 255.0
        for y in 0..<size {
            let srcRow = (size - 1 - y) * bytesPerRow
            let dstRow = y * size
            for x in 0..<size {
                let p = srcRow + x * 4
                out[dstRow + x]             = Float(rgba[p])     * inv   // R
                out[plane + dstRow + x]     = Float(rgba[p + 1]) * inv   // G
                out[2 * plane + dstRow + x] = Float(rgba[p + 2]) * inv   // B
            }
        }
        return out
    }

    // MARK: - YOLO-seg post-processing

    /// Top-level decoder: takes raw model output, produces the guidance dict
    /// the JS side hands to `announce()`.
    private func buildGuidance(detection detPtr: UnsafePointer<Float>,
                               prototypes protoPtr: UnsafePointer<Float>,
                               pixelBuffer: CVPixelBuffer) -> [String: Any] {

        // 1) Decode detection tensor → list of (classIdx, score, box, mask coefs)
        let detections = decodeDetections(detPtr)

        // 2) NMS per class
        let kept = nms(detections, iouThreshold: Self.nmsIouThreshold)

        // 3) Union masks per class (so we can analyse "all sidewalk together")
        //    Mask is 160x160 binary; we work directly at that resolution and
        //    only upsample logically (grid cell ratios) when we analyse.
        var classMaskUnion = [[UInt8]](repeating: [UInt8](repeating: 0,
                                                          count: Self.maskProtoSize * Self.maskProtoSize),
                                        count: Self.classCount)
        var perClassCount = [Int](repeating: 0, count: Self.classCount)

        let protoFlat = protoPtr
        let protoStride = Self.maskProtoSize * Self.maskProtoSize     // 25600 floats per channel

        for det in kept {
            if det.classIdx < 0 || det.classIdx >= Self.classCount { continue }
            perClassCount[det.classIdx] += 1
            // mask = sigmoid(sum_k coef_k * proto_k), cropped to box
            // box is in 640x640 model space; convert to 160x160 mask space.
            let bx0 = Int((det.box.minX / Self.modelInputSize) * CGFloat(Self.maskProtoSize)).clamped(0, Self.maskProtoSize - 1)
            let by0 = Int((det.box.minY / Self.modelInputSize) * CGFloat(Self.maskProtoSize)).clamped(0, Self.maskProtoSize - 1)
            let bx1 = Int((det.box.maxX / Self.modelInputSize) * CGFloat(Self.maskProtoSize)).clamped(0, Self.maskProtoSize - 1)
            let by1 = Int((det.box.maxY / Self.modelInputSize) * CGFloat(Self.maskProtoSize)).clamped(0, Self.maskProtoSize - 1)

            // Walk only inside the box -- saves a lot of compute on small detections.
            for y in by0...by1 {
                let rowBase = y * Self.maskProtoSize
                for x in bx0...bx1 {
                    var acc: Float = 0
                    let pi = rowBase + x
                    for k in 0..<Self.maskProtoChannels {
                        acc += det.maskCoef[k] * protoFlat[k * protoStride + pi]
                    }
                    // sigmoid
                    let s = 1.0 / (1.0 + expf(-acc))
                    if s >= Self.maskBinaryThreshold {
                        classMaskUnion[det.classIdx][pi] = 1
                    }
                }
            }
        }

        // 4) Coverage fractions per class (over the full 160x160 frame).
        var areaFraction = [Float](repeating: 0, count: Self.classCount)
        let totalPixels = Float(Self.maskProtoSize * Self.maskProtoSize)
        for c in 0..<Self.classCount {
            var sum: Int = 0
            for b in classMaskUnion[c] { sum += Int(b) }
            areaFraction[c] = Float(sum) / totalPixels
        }

        // 5) Open-path analysis on sidewalk mask (cls=3).
        let openPath = analyseOpenPath(maskBitmap: classMaskUnion[3],
                                       size: Self.maskProtoSize)

        // 6) Curb-in-fan: is curb_down (0) or curb_up (1) anywhere in the
        //    bottom-centre wedge? We approximate the fan as the bottom-half
        //    centre 3 grid columns (j = 2,3,4 of 7 cols, i = 1,2 of 3 rows).
        let curbDownInFan  = anyMaskPixel(in: classMaskUnion[0], inFanZone: true)
        let curbUpInFan    = anyMaskPixel(in: classMaskUnion[1], inFanZone: true)
        let curbDownPresent = perClassCount[0] > 0
        let curbUpPresent   = perClassCount[1] > 0

        // 7) Depth source for this scan: LiDAR (shared AR session, free) >
        //    NN (YOLO26-depth on the same frame) > none. With no sampler the
        //    curb distances fall back to the crude pinhole estimate — exactly
        //    the pre-depth behavior.
        var depthSource = "none"
        var depthLatencyMs: Double? = nil
        var sampler: ((Int, Int) -> Float?)? = nil
        if GeoFixTracker.shared.lidarDepthAvailable,
           let pd = GeoFixTracker.shared.latestPortraitDepth() {
            depthSource = "lidar"
            sampler = Self.makeLidarSampler(pd, pixelBuffer: pixelBuffer)
        } else if depthRequested, let map = depthEstimator.estimateDepth(pixelBuffer) {
            depthSource = "nn"
            depthLatencyMs = map.latencyMs
            sampler = Self.makeNnSampler(map, pixelBuffer: pixelBuffer)
        }

        // 8) Distances. Curb: median depth over curb-mask pixels in the fan
        //    (thin band -> median is the curb line). Obstacle: whatever in
        //    the center fan is NOT sidewalk; median of the nearest quartile
        //    tracks the closest surface while rejecting speckle.
        let curbDownDistFt = curbDownInFan
            ? (maskDepthFt(mask: classMaskUnion[0], sampler: sampler, invert: false)
                ?? estimateForwardDistanceFt(of: classMaskUnion[0], size: Self.maskProtoSize))
            : nil
        let curbUpDistFt = curbUpInFan
            ? (maskDepthFt(mask: classMaskUnion[1], sampler: sampler, invert: false)
                ?? estimateForwardDistanceFt(of: classMaskUnion[1], size: Self.maskProtoSize))
            : nil
        var obstacleDistFt: Double? = nil
        if openPath.intensity == "weak" {
            obstacleDistFt = maskDepthFt(
                mask: classMaskUnion[3], sampler: sampler, invert: true)
            if obstacleDistFt == nil {
                // No depth source (or too few valid samples): fall back to
                // the pinhole estimate on the non-sidewalk region of the
                // fan, so obstacle/narrow phrases ALWAYS carry a distance.
                // Crude (2-30 ft, lowest-pixel mapping) but honest enough,
                // and depth sources take precedence whenever available.
                let size = Self.maskProtoSize
                var inverted = [UInt8](repeating: 0, count: size * size)
                let topY = size / 3
                let xLo = (2 * size) / 7
                let xHi = (5 * size) / 7
                for y in topY..<size {
                    let rb = y * size
                    for x in xLo..<xHi where classMaskUnion[3][rb + x] == 0 {
                        inverted[rb + x] = 1
                    }
                }
                obstacleDistFt = estimateForwardDistanceFt(of: inverted, size: size)
            }
        }

        // 8c) Ground-conditioned depth obstacle detection: catches solid
        // objects the mask classes are blind to and can veto "Path is
        // clear" (composeGuidance).
        var depthObstacles: [DepthObstacle] = []
        var depthObstacleMask: [UInt8]? = nil
        if let sampler {
            let det = detectDepthObstacle(classMaskUnion: classMaskUnion, sampler: sampler)
            depthObstacles = det.obstacle
            depthObstacleMask = det.mask
        }
        let depthObstacle = depthObstacles.min { $0.distFt < $1.distFt }

        // 9) Combine everything into a single human sentence.
        let guidance = composeGuidance(direction: openPath.direction,
                                       intensity: openPath.intensity,
                                       sidewalkArea: areaFraction[3],
                                       roadArea: areaFraction[2],
                                       curbDownInFan: curbDownInFan,
                                       curbUpInFan: curbUpInFan,
                                       curbDownDistFt: curbDownDistFt,
                                       curbUpDistFt: curbUpDistFt,
                                       obstacleDistFt: obstacleDistFt,
                                       depthObstacles: depthObstacles)

        var dict: [String: Any] = [
            "guidance":        guidance,
            "direction":       openPath.direction,     // "left" | "center" | "right" | "unknown"
            "intensity":       openPath.intensity,     // "strong" | "weak" | "none"
            "sidewalkArea":    areaFraction[3],
            "roadArea":        areaFraction[2],
            "curbDownAhead":   curbDownInFan,
            "curbUpAhead":     curbUpInFan,
            "curbDownDistFt":  curbDownDistFt as Any,
            "curbUpDistFt":    curbUpDistFt as Any,
            "curbDownPresent": curbDownPresent,
            "curbUpPresent":   curbUpPresent,
            "obstacleDistFt":  obstacleDistFt as Any,
            "depthObstacleDistFt": depthObstacle.map { $0.distFt } as Any,
            "depthObstacleDirection": depthObstacle?.direction ?? "",
            "depthSource":     depthSource,            // "lidar" | "nn" | "none"
            "depthLatencyMs":  depthLatencyMs as Any,
            "depthModel":      depthEstimator.currentVariant?.rawValue ?? "",
        ]

        // Debug overlay: only composited when explicitly requested, since it
        // costs an extra image encode per frame.
        if wantPreview,
           let jpeg = composePreview(
               pixelBuffer: pixelBuffer, classMaskUnion: classMaskUnion,
               depthSampler: sampler, depthObstacleMask: depthObstacleMask,
               depthBanner: depthSource == "none" ? nil
                   : "\(depthSource)\(depthObstacle.map { String(format: " · obj %.0f ft %@", $0.distFt, $0.direction) } ?? "")") {
            dict["previewJpeg"] = jpeg
        }

        return dict
    }

    // ---- Debug preview compositing --------------------------------------

    /// Composite the model's per-class segmentation masks as translucent
    /// colored regions over the camera frame, returning a base64 JPEG. The
    /// frame is letterboxed into a square exactly like the model's `.scaleFit`
    /// input so the 160x160 masks line up with what the model actually saw.
    private func composePreview(pixelBuffer: CVPixelBuffer,
                                classMaskUnion: [[UInt8]],
                                depthSampler: ((Int, Int) -> Float?)? = nil,
                                depthObstacleMask: [UInt8]? = nil,
                                depthBanner: String? = nil) -> String? {
        let target: CGFloat = 320
        let maskSize = Self.maskProtoSize

        // Base camera image (raw buffer, same orientation the model received).
        let ci = CIImage(cvPixelBuffer: pixelBuffer)
        guard let baseCG = Self.ciContext.createCGImage(ci, from: ci.extent) else { return nil }

        // Build a straight-alpha RGBA overlay at mask resolution. Premultiply
        // so it draws correctly through CoreGraphics. Priority keeps curbs
        // visible where classes overlap: curb_down > curb_up > sidewalk > road.
        let colors: [(UInt8, UInt8, UInt8)] = [
            (255, 59, 48),    // 0 curb_down  (red)
            (255, 149, 0),    // 1 curb_up    (orange)
            (0, 122, 255),    // 2 road       (blue)
            (52, 199, 89),    // 3 sidewalk   (green)
        ]
        let priority = [0, 1, 3, 2]
        let alpha: UInt8 = 140
        let af = Float(alpha) / 255.0
        let bpp = 4
        let bytesPerRow = maskSize * bpp
        var rgba = [UInt8](repeating: 0, count: maskSize * maskSize * bpp)
        for pi in 0..<(maskSize * maskSize) {
            var chosen = -1
            for c in priority where classMaskUnion[c][pi] != 0 { chosen = c; break }
            if chosen < 0 { continue }
            let col = colors[chosen]
            let o = pi * bpp
            rgba[o]     = UInt8(Float(col.0) * af)
            rgba[o + 1] = UInt8(Float(col.1) * af)
            rgba[o + 2] = UInt8(Float(col.2) * af)
            rgba[o + 3] = alpha
        }
        let space = CGColorSpaceCreateDeviceRGB()
        guard let provider = CGDataProvider(data: Data(rgba) as CFData),
              let overlayCG = CGImage(
                  width: maskSize, height: maskSize,
                  bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: bytesPerRow,
                  space: space,
                  bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                  provider: provider, decode: nil, shouldInterpolate: false,
                  intent: .defaultIntent) else { return nil }

        // Letterbox the base frame into the square; the mask overlay covers
        // the full square (it includes the letterbox bars, as the model saw).
        let imgW = CGFloat(baseCG.width), imgH = CGFloat(baseCG.height)
        let scale = min(target / imgW, target / imgH)
        let drawW = imgW * scale, drawH = imgH * scale
        let ox = (target - drawW) / 2, oy = (target - drawH) / 2

        // Optional depth inset (bottom-right, 40%) + text banner.
        let inset: CGImage? = depthSampler.flatMap {
            depthInsetImage(sampler: $0, obstacleMask: depthObstacleMask)
        }

        let renderer = UIGraphicsImageRenderer(size: CGSize(width: target, height: target))
        let out = renderer.image { rctx in
            UIColor.black.setFill()
            rctx.fill(CGRect(x: 0, y: 0, width: target, height: target))
            UIImage(cgImage: baseCG).draw(in: CGRect(x: ox, y: oy, width: drawW, height: drawH))
            rctx.cgContext.interpolationQuality = .none
            UIImage(cgImage: overlayCG).draw(in: CGRect(x: 0, y: 0, width: target, height: target))
            if let inset {
                let s = target * 0.4
                let rect = CGRect(x: target - s - 4, y: target - s - 4, width: s, height: s)
                UIImage(cgImage: inset).draw(in: rect, blendMode: .normal, alpha: 0.9)
                UIColor.white.setStroke()
                rctx.cgContext.stroke(rect, width: 1)
            }
            if let depthBanner {
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.monospacedSystemFont(ofSize: 11, weight: .semibold),
                    .foregroundColor: UIColor.white,
                    .backgroundColor: UIColor.black.withAlphaComponent(0.6),
                ]
                (" " + depthBanner + " " as NSString).draw(at: CGPoint(x: 4, y: 4), withAttributes: attrs)
            }
        }
        return out.jpegData(compressionQuality: 0.5)?.base64EncodedString()
    }

    // ---- Detection decode ------------------------------------------------

    private struct DecodedDet {
        let classIdx: Int
        let score: Float
        let box: CGRect             // in 640x640 model space
        let maskCoef: [Float]       // length 32
    }

    /// Walk all 8400 anchors, keep those with max class confidence >=
    /// `confidenceThreshold`. The tensor layout is channels-major:
    /// index = channel * 8400 + anchor. Both engines hand us the identical
    /// `[1, 40, 8400]` buffer, so this is shared verbatim.
    private func decodeDetections(_ p: UnsafePointer<Float>) -> [DecodedDet] {
        let A = Self.anchorCount
        var out: [DecodedDet] = []
        out.reserveCapacity(256)

        let classCount = Self.classCount
        let coefStart  = 4 + classCount       // = 8 in our 40-channel layout

        for k in 0..<A {
            // Find the best class for this anchor.
            var bestCls = 0
            var bestScore: Float = 0
            for c in 0..<classCount {
                let s = p[(4 + c) * A + k]
                if s > bestScore { bestScore = s; bestCls = c }
            }
            if bestScore < Self.confidenceThreshold { continue }

            // YOLO box is centre-x, centre-y, width, height in 640px space.
            let cx = CGFloat(p[0 * A + k])
            let cy = CGFloat(p[1 * A + k])
            let w  = CGFloat(p[2 * A + k])
            let h  = CGFloat(p[3 * A + k])
            let box = CGRect(x: cx - w * 0.5, y: cy - h * 0.5, width: w, height: h)

            // Mask coefficients.
            var coef = [Float](repeating: 0, count: Self.maskProtoChannels)
            for ki in 0..<Self.maskProtoChannels {
                coef[ki] = p[(coefStart + ki) * A + k]
            }

            out.append(DecodedDet(classIdx: bestCls, score: bestScore, box: box, maskCoef: coef))
        }
        return out
    }

    /// Standard greedy NMS, applied independently per class.
    private func nms(_ dets: [DecodedDet], iouThreshold: Float) -> [DecodedDet] {
        var byClass = [Int: [DecodedDet]]()
        for d in dets { byClass[d.classIdx, default: []].append(d) }
        var kept: [DecodedDet] = []
        for (_, list) in byClass {
            let sorted = list.sorted { $0.score > $1.score }
            var alive = [Bool](repeating: true, count: sorted.count)
            for i in 0..<sorted.count where alive[i] {
                kept.append(sorted[i])
                for j in (i+1)..<sorted.count where alive[j] {
                    if iou(sorted[i].box, sorted[j].box) > iouThreshold { alive[j] = false }
                }
            }
        }
        return kept
    }

    private func iou(_ a: CGRect, _ b: CGRect) -> Float {
        let inter = a.intersection(b)
        if inter.isNull || inter.isEmpty { return 0 }
        let interA = Float(inter.width * inter.height)
        let uA = Float(a.width * a.height + b.width * b.height) - interA
        return uA > 0 ? interA / uA : 0
    }

    // ---- Open path 3x7 grid (ported from OpenPathAnalyzer) ---------------

    private struct OpenPathResult {
        let direction: String   // "left" | "center" | "right" | "unknown"
        let intensity: String   // "strong" | "weak" | "none"
    }

    private func analyseOpenPath(maskBitmap: [UInt8], size: Int) -> OpenPathResult {
        // Need *some* sidewalk pixels at all -- otherwise nothing to analyse.
        var topY = size
        for y in 0..<size {
            let rowBase = y * size
            var rowHas = false
            for x in 0..<size { if maskBitmap[rowBase + x] != 0 { rowHas = true; break } }
            if rowHas { topY = y; break }
        }
        if topY >= size { return OpenPathResult(direction: "unknown", intensity: "none") }

        // Clamp top to a sensible range so a single sidewalk pixel near the
        // top of the frame doesn't stretch the grid over the whole image.
        topY = max(Int(0.10 * Double(size)), min(Int(0.50 * Double(size)), topY))
        let gridHeight = size - topY
        let cellH = gridHeight / Self.gridRows
        let cellW = size / Self.gridCols
        if cellH < 1 || cellW < 1 { return OpenPathResult(direction: "unknown", intensity: "none") }

        // 3x7 raw_scores (coverage per cell)
        var raw = Array(repeating: Array(repeating: Float(0), count: Self.gridCols), count: Self.gridRows)
        for r in 0..<Self.gridRows {
            let y0 = topY + r * cellH
            let y1 = min(topY + (r + 1) * cellH, size)
            for c in 0..<Self.gridCols {
                let x0 = c * cellW
                let x1 = min((c + 1) * cellW, size)
                var sum: Int = 0
                for y in y0..<y1 {
                    let rb = y * size
                    for x in x0..<x1 { sum += Int(maskBitmap[rb + x]) }
                }
                let total = (y1 - y0) * (x1 - x0)
                raw[r][c] = total > 0 ? Float(sum) / Float(total) : 0
            }
        }

        // 2x5 adjusted_scores: 0.4 C + 0.2 T + 0.1 (L + R + TR + TL)
        var adj = Array(repeating: Array(repeating: Float(0), count: Self.decisionCols), count: Self.decisionRows)
        for r in 0..<Self.decisionRows {
            for c in 0..<Self.decisionCols {
                let i = r + Self.decisionStartRow
                let j = c + Self.decisionStartCol
                let C  = raw[i  ][j  ]
                let T  = raw[i-1][j  ]
                let L  = raw[i  ][j-1]
                let R  = raw[i  ][j+1]
                let TR = raw[i-1][j+1]
                let TL = raw[i-1][j-1]
                adj[r][c] = 0.4 * C + 0.2 * T + 0.1 * (L + R + TR + TL)
            }
        }
        // Centre-column boost and high-score boost (rules 1 & 2 in the paper).
        let centerCol = 2
        for r in 0..<Self.decisionRows {
            adj[r][centerCol] += 0.05
            for c in 0..<Self.decisionCols where adj[r][c] > 0.95 { adj[r][c] += 0.05 }
        }
        // If everything is essentially saturated, walk straight.
        if adj.allSatisfy({ $0.allSatisfy { $0 >= 0.99 } }) {
            return OpenPathResult(direction: "center", intensity: "strong")
        }

        // Pick the column with the highest column-sum of adjusted scores.
        var bestCol = 0; var bestSum: Float = -1
        for c in 0..<Self.decisionCols {
            var s: Float = 0
            for r in 0..<Self.decisionRows { s += adj[r][c] }
            if s > bestSum { bestSum = s; bestCol = c }
        }
        let direction: String =
            bestCol <= 1 ? "left" : (bestCol >= 3 ? "right" : "center")
        let intensity: String
        if bestSum < 0.8 { intensity = "none" }
        else if adj[0][bestCol] >= 0.9 { intensity = "strong" }
        else { intensity = "weak" }
        return OpenPathResult(direction: direction, intensity: intensity)
    }

    // ---- Curb "fan zone" check -------------------------------------------

    /// True if any mask pixel falls in the bottom-centre wedge of the
    /// frame -- our coarse proxy for "directly in front of the user".
    /// Wedge is the centre 3 columns × bottom 2 rows of the 3x7 grid.
    private func anyMaskPixel(in maskBitmap: [UInt8], inFanZone: Bool) -> Bool {
        let size = Self.maskProtoSize
        let topY = size / 3                  // bottom 2/3 of the image
        let xLo  = (2 * size) / 7            // centre 3/7 columns
        let xHi  = (5 * size) / 7
        for y in topY..<size {
            let rb = y * size
            for x in xLo..<xHi where maskBitmap[rb + x] != 0 { return true }
        }
        return false
    }

    /// Crude pin-hole distance estimate for an object directly ahead.
    /// We anchor on the LOWEST mask pixel (closest to the camera). Mapping
    /// is empirical for a phone held vertically at ~chest height:
    ///   y_norm = 1   (mask touches bottom of frame)  -> ~ 2 ft
    ///   y_norm = 0.5 (mask centred in the frame)     -> ~10 ft
    ///   y_norm = 0   (mask near top of frame)        -> ~25 ft
    /// Returned values are clamped to [2, 30] ft.
    private func estimateForwardDistanceFt(of maskBitmap: [UInt8], size: Int) -> Double {
        var lowestY: Int = -1
        for y in stride(from: size - 1, through: 0, by: -1) {
            let rb = y * size
            for x in 0..<size where maskBitmap[rb + x] != 0 { lowestY = y; break }
            if lowestY >= 0 { break }
        }
        if lowestY < 0 { return 30 }
        let yNorm = Double(lowestY) / Double(size - 1)
        let dist = 2.0 + (1.0 - yNorm) * 23.0
        return max(2.0, min(30.0, dist))
    }

    // ---- Depth sampling (LiDAR / NN) -------------------------------------

    /// Assumed phone height for the slant correction: depth is
    /// line-of-sight; horizontal distance = sqrt(d^2 - h^2).
    private static let phoneHeightM: Float = 1.2
    private static let mToFt = 3.28084

    /// Mask-space (x, y in 160x160) -> meters for the NN depth map. Both
    /// segmentation and the depth model letterbox the same portrait buffer
    /// via Vision .scaleFit, so normalized square coordinates are shared:
    /// pure scaling, no geometry. CRITICALLY the letterbox bars are
    /// EXCLUDED: the model hallucinates garbage (usually "very near") for
    /// the black padding, and sampling it manufactured permanent phantom
    /// obstacles hugging the left/right screen edges (field screenshot:
    /// magenta bars, spurious "object N ft to your right" announcements).
    private static func makeNnSampler(
        _ map: DepthMap, pixelBuffer: CVPixelBuffer
    ) -> (Int, Int) -> Float? {
        let frameW = Float(CVPixelBufferGetWidth(pixelBuffer))
        let frameH = Float(CVPixelBufferGetHeight(pixelBuffer))
        let padX = (1 - min(1, frameW / frameH)) / 2
        let padY = (1 - min(1, frameH / frameW)) / 2
        let scale = Float(map.side) / Float(maskProtoSize)
        return { mx, my in
            let u = (Float(mx) + 0.5) / Float(maskProtoSize)
            let v = (Float(my) + 0.5) / Float(maskProtoSize)
            guard u >= padX, u < 1 - padX, v >= padY, v < 1 - padY else {
                return nil    // letterbox bar: no real scene content here
            }
            let dx = min(map.side - 1, Int((Float(mx) + 0.5) * scale))
            let dy = min(map.side - 1, Int((Float(my) + 0.5) * scale))
            let d = map.values[dy * map.side + dx]
            return (d >= DepthEstimator.minValidM && d <= DepthEstimator.maxValidM) ? d : nil
        }
    }

    /// Mask-space -> meters for LiDAR depth. The depth map is the raw
    /// portrait frame (NOT letterboxed), so mask coordinates un-letterbox
    /// first: for a 3:4 portrait frame fit into the square, content spans
    /// the middle `aspect` of the width, full height. Confidence below
    /// medium is invalid.
    private static func makeLidarSampler(
        _ pd: PortraitDepth, pixelBuffer: CVPixelBuffer
    ) -> (Int, Int) -> Float? {
        let frameW = Float(CVPixelBufferGetWidth(pixelBuffer))
        let frameH = Float(CVPixelBufferGetHeight(pixelBuffer))
        let aspect = min(1, frameW / frameH)     // portrait: < 1
        let padX = (1 - aspect) / 2
        return { mx, my in
            let u = (Float(mx) + 0.5) / Float(maskProtoSize)
            let v = (Float(my) + 0.5) / Float(maskProtoSize)
            let ux = (u - padX) / aspect
            guard ux >= 0, ux < 1 else { return nil }   // letterbox bar
            let dx = min(pd.width - 1, Int(ux * Float(pd.width)))
            let dy = min(pd.height - 1, Int(v * Float(pd.height)))
            let idx = dy * pd.width + dx
            if let conf = pd.confidence, conf[idx] < 1 { return nil } // < medium
            let d = pd.depth[idx]
            return (d >= DepthEstimator.minValidM && d <= DepthEstimator.maxValidM) ? d : nil
        }
    }

    /// Distance (ft, slant-corrected) to a mask region inside the fan
    /// wedge. `invert: false` samples where the mask IS set (curb bands);
    /// `invert: true` samples where it is NOT set (obstacle = non-sidewalk
    /// in the fan) and uses the median of the nearest quartile so far
    /// background mixed into "not sidewalk" doesn't inflate the estimate.
    /// Returns nil without a sampler or with too few valid samples.
    private func maskDepthFt(
        mask: [UInt8], sampler: ((Int, Int) -> Float?)?, invert: Bool
    ) -> Double? {
        guard let sampler else { return nil }
        let size = Self.maskProtoSize
        let topY = size / 3
        let xLo = (2 * size) / 7
        let xHi = (5 * size) / 7
        var samples: [Float] = []
        var y = topY
        while y < size {
            let rb = y * size
            var x = xLo
            while x < xHi {
                let inMask = mask[rb + x] != 0
                if inMask != invert, let d = sampler(x, y) {
                    samples.append(d)
                }
                x += 2
            }
            y += 2
        }
        // Obstacle sampling was 30 minimum, which dropped the distance for
        // small/partial obstacles more often than it protected against
        // noise; 12 keeps the nearest-quartile median meaningful while
        // letting most real obstacles report.
        let minSamples = invert ? 12 : 5
        guard samples.count >= minSamples else { return nil }
        samples.sort()
        let d: Float
        if invert {
            let quartile = samples.prefix(max(1, samples.count / 4))
            d = quartile[quartile.count / 2]
        } else {
            d = samples[samples.count / 2]
        }
        let horizontal = sqrtf(max(0, d * d - Self.phoneHeightM * Self.phoneHeightM))
        return Double(horizontal) * Self.mToFt
    }

    /// Quantize a distance for speech: fine granularity near, coarse far,
    /// omitted (nil) beyond usefulness/trustworthiness.
    static func quantizeFeetForSpeech(_ ft: Double) -> Int? {
        if ft > 60 { return nil }
        if ft < 8 { return max(1, Int(ft.rounded())) }
        if ft <= 20 { return Int((ft / 2).rounded()) * 2 }
        return Int((ft / 5).rounded()) * 5
    }

    // ---- Depth-only obstacle detection (ground-conditioned) --------------

    struct DepthObstacle {
        let direction: String   // "left" | "center" | "right"
        let distFt: Double
        let pixelCount: Int
    }

    /// Semantics-free solid-object detection: the per-row ground depth is
    /// the median depth of GROUND-class pixels (sidewalk/road) in that row
    /// -- observed, not assumed, so slopes and ramps self-calibrate. Any
    /// sampled pixel meaningfully closer than its row's ground (>= 0.5 m
    /// and >= 18% nearer) is part of a solid object, regardless of what
    /// the segmentation labels it -- benches, bollards, scooters, and
    /// overhangs the mask classes are blind to. Returns the nearest
    /// qualifying cluster by screen third, plus the obstacle-pixel bitmap
    /// for the debug preview.
    private func detectDepthObstacle(
        classMaskUnion: [[UInt8]],
        sampler: (Int, Int) -> Float?
    ) -> (obstacle: [DepthObstacle], mask: [UInt8]) {
        let size = Self.maskProtoSize
        let topY = size / 3
        var mask = [UInt8](repeating: 0, count: size * size)

        // Row ground model from ground-class pixels.
        var groundMed = [Float](repeating: -1, count: size)
        var y = topY
        while y < size {
            var vals: [Float] = []
            let rb = y * size
            var x = 0
            while x < size {
                if classMaskUnion[3][rb + x] != 0 || classMaskUnion[2][rb + x] != 0,
                   let d = sampler(x, y) {
                    vals.append(d)
                }
                x += 2
            }
            if vals.count >= 6 {
                vals.sort()
                groundMed[y] = vals[vals.count / 2]
            }
            y += 2
        }
        // Fill unmeasured rows from the nearest measured neighbor below
        // (nearer ground is the conservative choice), then above.
        var lastKnown: Float = -1
        y = size - 1
        while y >= topY {
            if groundMed[y] > 0 { lastKnown = groundMed[y] }
            else if lastKnown > 0 { groundMed[y] = lastKnown }
            y -= 1
        }
        lastKnown = -1
        y = topY
        while y < size {
            if groundMed[y] > 0 { lastKnown = groundMed[y] }
            else if lastKnown > 0 { groundMed[y] = lastKnown }
            y += 1
        }

        // Obstacle pixels + per-third depth collections. With NO ground
        // rows at all (wall/fence/crowd fills the view -- exactly the "No
        // path detected" scene), fall back to proximity mode: anything
        // within 4.5 m is a solid object worth reporting even though no
        // ground reference exists.
        let anyGround = groundMed[topY..<size].contains { $0 > 0 }
        var thirds: [[Float]] = [[], [], []]
        y = topY
        while y < size {
            let rb = y * size
            let ground = groundMed[y]
            var x = 0
            while x < size {
                if let d = sampler(x, y) {
                    let isObstacle = anyGround
                        ? (ground > 0 && ground - d >= 0.5 && d <= ground * 0.82)
                        : d <= 4.5
                    if isObstacle {
                        mask[rb + x] = 1
                        thirds[min(2, x * 3 / size)].append(d)
                    }
                }
                x += 2
            }
            y += 2
        }

        let names = ["left", "center", "right"]
        var found: [DepthObstacle] = []
        for t in 0..<3 where thirds[t].count >= 25 {
            var vals = thirds[t]
            vals.sort()
            let quartile = vals.prefix(max(1, vals.count / 4))
            let d = quartile[quartile.count / 2]
            let horizontal = sqrtf(max(0, d * d - Self.phoneHeightM * Self.phoneHeightM))
            let ft = Double(horizontal) * Self.mToFt
            found.append(DepthObstacle(direction: names[t], distFt: ft, pixelCount: vals.count))
        }
        return (found, mask)
    }

    /// Colorized depth inset for the debug preview: near = red, far =
    /// blue (0.5-12 m ramp), depth-detected obstacle pixels magenta,
    /// letterbox/invalid transparent. Mask-space resolution -- it reuses
    /// the exact sampler the guidance used, so what you see is what the
    /// fusion saw.
    private func depthInsetImage(
        sampler: (Int, Int) -> Float?,
        obstacleMask: [UInt8]?
    ) -> CGImage? {
        let size = Self.maskProtoSize
        var rgba = [UInt8](repeating: 0, count: size * size * 4)
        for y in 0..<size {
            for x in 0..<size {
                let o = (y * size + x) * 4
                if let m = obstacleMask, m[y * size + x] != 0 {
                    rgba[o] = 255; rgba[o + 1] = 0; rgba[o + 2] = 255; rgba[o + 3] = 255
                    continue
                }
                guard let d = sampler(x, y) else { continue }
                let t = min(1, max(0, (d - 0.5) / 11.5))
                // Simple near-red -> far-blue ramp through green.
                let r = UInt8(max(0, 1 - 2 * t) * 255)
                let g = UInt8((1 - abs(2 * t - 1)) * 255)
                let b = UInt8(max(0, 2 * t - 1) * 255)
                rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255
            }
        }
        let space = CGColorSpaceCreateDeviceRGB()
        guard let provider = CGDataProvider(data: Data(rgba) as CFData) else { return nil }
        return CGImage(
            width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 32,
            bytesPerRow: size * 4, space: space,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false,
            intent: .defaultIntent)
    }

    // ---- Guidance composition -------------------------------------------

    private func composeGuidance(direction: String,
                                 intensity: String,
                                 sidewalkArea: Float,
                                 roadArea: Float,
                                 curbDownInFan: Bool,
                                 curbUpInFan: Bool,
                                 curbDownDistFt: Double?,
                                 curbUpDistFt: Double?,
                                 obstacleDistFt: Double? = nil,
                                 depthObstacles: [DepthObstacle] = []) -> String {
        let depthObstacle = depthObstacles.min { $0.distFt < $1.distFt }
        // Side objects within 15 ft explain WHY a path is narrow.
        func sideClause() -> String {
            let sides = depthObstacles
                .filter { $0.direction != "center" && $0.distFt <= 15 }
                .sorted { $0.distFt < $1.distFt }
                .compactMap { o -> String? in
                    guard let q = Self.quantizeFeetForSpeech(o.distFt) else { return nil }
                    return "object \(q) feet to your \(o.direction)"
                }
            if sides.isEmpty { return "" }
            return ", " + sides.joined(separator: " and ")
        }

        // Nothing recognisable in view: still report a depth-detected
        // solid object -- when the camera faces a wall, fence, or crowd,
        // "what is blocking me and how far" matters MORE than path talk,
        // and the old early return silenced it entirely.
        if sidewalkArea < 0.02 && roadArea < 0.02 && !curbDownInFan && !curbUpInFan {
            if let od = depthObstacle, od.distFt <= 40,
               let q = Self.quantizeFeetForSpeech(od.distFt) {
                let dir = od.direction == "center" ? "ahead"
                    : "to your \(od.direction)"
                return "No clear path. Object \(dir), about \(q) feet."
            }
            return "No path detected. Point the phone forward and try again."
        }

        // Curb has highest priority -- the user could step into traffic
        // or trip if we let path guidance speak first.
        var parts: [String] = []
        if curbUpInFan, let d = curbUpDistFt {
            if let q = Self.quantizeFeetForSpeech(d) {
                parts.append("Curb up \(q) feet ahead, step up cautiously.")
            } else {
                parts.append("Curb up ahead, step up cautiously.")
            }
        } else if curbDownInFan, let d = curbDownDistFt {
            if let q = Self.quantizeFeetForSpeech(d) {
                parts.append("Curb down \(q) feet ahead, step down cautiously.")
            } else {
                parts.append("Curb down ahead, step down cautiously.")
            }
        }

        // Obstacle distance clause, present only when a depth source gave a
        // trustworthy estimate (see maskDepthFt); phrases degrade to the
        // pre-depth wording without it.
        let about = obstacleDistFt
            .flatMap(Self.quantizeFeetForSpeech)
            .map { ", about \($0) feet" } ?? ""

        // Path direction. A depth-detected solid object in the center
        // corridor within 30 ft VETOES "Path is clear" -- segmentation
        // says the sidewalk is open, but geometry says something solid is
        // standing on it (bench, bollard, scooter, overhang).
        let centerObject: Int? = (depthObstacle?.direction == "center")
            ? depthObstacle.flatMap { $0.distFt <= 30 ? Self.quantizeFeetForSpeech($0.distFt) : nil }
            : nil
        switch (direction, intensity) {
        case ("center", "strong"):
            if let q = centerObject {
                parts.append("Object ahead, about \(q) feet, path otherwise clear.")
            } else {
                parts.append("Path is clear, continue straight.")
            }
        case ("center", "weak"):
            parts.append("Sidewalk narrow ahead\(sideClause()), proceed with caution.")
        case ("left", "strong"):
            parts.append("Sidewalk continues to your left, turn left.")
        case ("left", "weak"):
            parts.append("Obstacle ahead\(about), move slightly to your left.")
        case ("right", "strong"):
            parts.append("Sidewalk continues to your right, turn right.")
        case ("right", "weak"):
            parts.append("Obstacle ahead\(about), move slightly to your right.")
        case (_, "none"):
            // Sidewalk visible but no clear gap. If road area is high,
            // the user is probably mid-street.
            if roadArea > 0.3 {
                parts.append("You appear to be on the road. Step back to the sidewalk.")
            } else if sidewalkArea < 0.10 {
                parts.append("Sidewalk hard to see ahead. Sweep the phone left and right.")
            } else {
                parts.append("Path unclear. Proceed slowly.")
            }
        default:
            parts.append("Path unclear.")
        }
        return parts.joined(separator: " ")
    }

    // ---- Helpers ---------------------------------------------------------

    private func bindFloatPointer(_ arr: MLMultiArray) -> UnsafePointer<Float> {
        return UnsafePointer<Float>(OpaquePointer(arr.dataPointer))
    }
}

// MARK: - Sample buffer delegate

extension PathScoutScanner: AVCaptureVideoDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput,
                       didOutput sampleBuffer: CMSampleBuffer,
                       from connection: AVCaptureConnection) {
        guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        frameLock.lock()
        latestPixelBuffer = pb
        frameLock.unlock()
    }
}

// MARK: - Tiny utility

private extension Int {
    func clamped(_ lo: Int, _ hi: Int) -> Int { Swift.max(lo, Swift.min(hi, self)) }
}
