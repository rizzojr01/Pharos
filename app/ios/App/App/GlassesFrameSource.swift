//
//  GlassesFrameSource.swift
//
//  Meta smart-glasses camera source (Meta Wearables Device Access Toolkit).
//  When "glasses mode" is on, PathScoutPlugin skips every phone camera
//  (its own AVCaptureSession AND the GeoFix camera-only AR bootstrap) and
//  pulls frames from here instead: the glasses stream raw video over the
//  local network, we retain the latest frame, and each scan converts it
//  to the portrait 32BGRA CVPixelBuffer layout the segmentation /
//  description pipelines already expect (mirroring
//  GeoFixTracker.latestPortraitBGRAFrame).
//
//  Lifecycle contract:
//    - setGlassesMode({enabled}) only flips a flag; the camera handoff
//      happens at the NEXT PathScout start() (the JS side restarts the
//      scan camera on mode change - no live mid-scan handoff natively).
//    - The glasses stream runs only while the scan loop is active AND
//      glasses mode is on (setStreamActive from PathScout start/stop),
//      so lowering the phone/stopping guidance also stops draining the
//      glasses battery.
//
//  Everything is compiled out (#else stub below) when the SPM package is
//  absent, so the app still builds without the toolkit.
//

import Capacitor
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import UIKit

#if canImport(MWDATCore) && canImport(MWDATCamera)

import MWDATCamera
import MWDATCore
#if DEBUG && canImport(MWDATMockDevice)
import MWDATMockDevice
#endif

// MARK: - Frame source

final class GlassesFrameSource: @unchecked Sendable {

    static let shared = GlassesFrameSource()

    /// Status callback -> MetaGlassesPlugin "glassesStatus" events.
    /// Dict shape: { state: String, detail: String? }.
    var onStatus: (([String: Any]) -> Void)?

    // State ---------------------------------------------------------------

    private let lock = NSLock()
    private var _glassesModeEnabled = false
    /// User toggle (MetaGlasses.setGlassesMode). Read by PathScoutPlugin
    /// at scan start() to pick the frame source.
    var glassesModeEnabled: Bool {
        get { lock.lock(); defer { lock.unlock() }; return _glassesModeEnabled }
        set { lock.lock(); _glassesModeEnabled = newValue; lock.unlock() }
    }

    // Latest frame: retain exactly ONE VideoFrame (it owns the shared
    // CMSampleBuffer - never mutated, read-only per SDK contract).
    private var latestVideoFrame: VideoFrame?
    private var lastFrameAt: CFAbsoluteTime = 0
    private var streamState: StreamState = .stopped
    private var warnedNoImageBuffer = false
    private static let ciContext = CIContext(options: [.cacheIntermediates: false])

    // SDK objects ---------------------------------------------------------

    private var session: DeviceSession?
    private var stream: MWDATCamera.Stream?
    private var tokens: [any AnyListenerToken] = []

    /// True while PathScout's scan loop is the consumer (start()..stop()).
    private var scanActive = false
    /// Set before an intentional stream/session stop so the state listener
    /// doesn't treat it as a drop and reconnect.
    private var expectingStop = false
    private var reconnectTask: Task<Void, Never>?
    private var retryIndex = 0
    private static let retryDelaysS: [Double] = [2, 5, 10]

    /// Streaming AND the newest frame is fresher than 2 s (host clock).
    var isProvidingFrames: Bool {
        lock.lock()
        defer { lock.unlock() }
        return streamState == .streaming
            && CFAbsoluteTimeGetCurrent() - lastFrameAt < 2.0
    }

    /// Coarse state string for glassesAvailability.
    var stateDescription: String {
        lock.lock()
        defer { lock.unlock() }
        if stream != nil { return String(describing: streamState) }
        if let session { return String(describing: session.state) }
        return "idle"
    }

    // MARK: Configure

    private static var configuredOnce = false
    /// Idempotent Wearables.configure() (must run before any other SDK
    /// call; AppDelegate invokes this at launch).
    static func ensureConfigured() {
        guard !configuredOnce else { return }
        configuredOnce = true
        do { try Wearables.configure() } catch {
            NSLog("[Glasses] Wearables.configure failed: \(error)")
        }
    }

    // MARK: Consumer gate (PathScout start/stop)

    /// The stream runs only while the scan loop is active AND glasses mode
    /// is enabled. PathScoutPlugin.start() calls setStreamActive(true)
    /// when it elects glasses frames; stop() calls setStreamActive(false).
    func setStreamActive(_ active: Bool) {
        lock.lock()
        scanActive = active
        if active { retryIndex = 0 }
        lock.unlock()
        if active && glassesModeEnabled {
            Task { await self.start() }
        } else if !active {
            stop()
        }
    }

    // MARK: Bring-up

    enum GlassesError: LocalizedError {
        case needsRegistration
        case permissionDenied
        case sessionStopped
        case timeout
        case streamRejected

        var errorDescription: String? {
            switch self {
            case .needsRegistration: return "Glasses are not registered with this app yet."
            case .permissionDenied:  return "Camera permission for the glasses was denied."
            case .sessionStopped:    return "The glasses session stopped before it was ready."
            case .timeout:           return "Timed out waiting for the glasses to connect."
            case .streamRejected:    return "The glasses refused a camera stream (session not started?)."
            }
        }
    }

    enum ConnectResult {
        case ok
        case needsRegistration
        case permissionDenied
        case failed(String)
    }

    /// Registration + permission + device session, but no stream: safe to
    /// call from the UI "connect" button before any scan runs.
    @discardableResult
    func connect() async -> ConnectResult {
        Self.ensureConfigured()
        let wearables = Wearables.shared

        guard wearables.registrationState == .registered else {
            emitStatus("needsRegistration")
            return .needsRegistration
        }
        // The device list syncs from Meta AI asynchronously -- right after
        // launch or a fresh approval it is EMPTY for a few seconds, and
        // permission calls throw .noDevice against an empty registry. Wait
        // for the sync before concluding the glasses are unreachable.
        if wearables.devices.isEmpty {
            emitStatus("waitingForDevice")
            let deadline = CFAbsoluteTimeGetCurrent() + 12
            while wearables.devices.isEmpty, CFAbsoluteTimeGetCurrent() < deadline {
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
        guard !wearables.devices.isEmpty else {
            let detail = "No glasses found. Open Meta AI and make sure your glasses show as connected, then try again."
            emitStatus("error", detail: detail)
            return .failed(detail)
        }
        do {
            var status = try await wearables.checkPermissionStatus(.camera)
            if status != .granted {
                status = try await wearables.requestPermission(.camera)
            }
            guard status == .granted else {
                emitStatus("permissionDenied")
                return .permissionDenied
            }
        } catch {
            // SDK errors carry speakable descriptions; "rawValue: 0" is
            // useless out loud. .noDevice (the common field case) means the
            // GLASSES aren't reachable -- a Meta AI / Bluetooth problem,
            // not a permission one.
            let detail: String
            if let pe = error as? PermissionError {
                detail = pe == .noDevice || pe == .noDeviceWithConnection
                    ? "No glasses found. Check they are connected in the Meta AI app, then try again."
                    : (pe.errorDescription ?? pe.description)
            } else {
                detail = (error as? LocalizedError)?.errorDescription
                    ?? String(describing: error)
            }
            emitStatus("error", detail: detail)
            return .failed(detail)
        }
        do {
            try await ensureSessionStarted()
            emitStatus("connected")
            return .ok
        } catch {
            let detail = (error as? LocalizedError)?.errorDescription
                ?? String(describing: error)
            emitStatus("error", detail: detail)
            return .failed(detail)
        }
    }

    /// Full bring-up: connect, then (while the scan consumer is active and
    /// glasses mode is on) attach the raw 7 fps medium stream.
    func start() async {
        switch await connect() {
        case .ok: break
        default: return
        }
        do {
            try startStreamIfNeeded()
        } catch {
            let detail = (error as? LocalizedError)?.errorDescription
                ?? String(describing: error)
            emitStatus("error", detail: detail)
        }
    }

    private func ensureSessionStarted() async throws {
        lock.lock()
        var session = self.session
        lock.unlock()

        if let existing = session, existing.state == .started { return }
        if session == nil {
            let selector = AutoDeviceSelector(wearables: Wearables.shared)
            let created = try Wearables.shared.createSession(deviceSelector: selector)
            lock.lock()
            self.session = created
            lock.unlock()
            session = created
        }
        guard let session else { throw GlassesError.sessionStopped }

        emitStatus("connecting")
        if session.state == .idle {
            try session.start()
        }
        // Poll rather than iterate stateStream(): AsyncStreams don't replay
        // the current state, so subscribe-after-transition would hang.
        let deadline = CFAbsoluteTimeGetCurrent() + 30
        while CFAbsoluteTimeGetCurrent() < deadline {
            switch session.state {
            case .started:
                return
            case .stopped, .stopping:
                throw GlassesError.sessionStopped
            default:
                try await Task.sleep(nanoseconds: 100_000_000)
            }
        }
        throw GlassesError.timeout
    }

    private func startStreamIfNeeded() throws {
        lock.lock()
        let shouldRun = scanActive && _glassesModeEnabled
        let session = self.session
        let alreadyStreaming = self.stream != nil
        lock.unlock()
        guard shouldRun, !alreadyStreaming, let session else { return }

        // Raw frames (CVPixelBuffer-backed), portrait 504x896, 7 fps: the
        // scan loop polls every ~3 s, so low fps keeps radio + battery cost
        // down while staying fresh under the 2 s isProvidingFrames window.
        let config = StreamConfiguration(videoCodec: .raw, resolution: .medium, frameRate: 7)
        guard let stream = try session.addStream(config: config) else {
            throw GlassesError.streamRejected
        }

        var toks: [any AnyListenerToken] = []
        toks.append(stream.statePublisher.listen { [weak self] state in
            self?.handleStreamState(state)
        })
        toks.append(stream.videoFramePublisher.listen { [weak self] frame in
            self?.handleVideoFrame(frame)
        })
        toks.append(stream.errorPublisher.listen { [weak self] error in
            self?.emitStatus("error", detail: String(describing: error))
        })

        lock.lock()
        self.stream = stream
        self.tokens = toks          // retained; dropping them unsubscribes
        self.expectingStop = false
        lock.unlock()

        stream.start()
    }

    /// Tear everything down: stream, session, listener tokens, buffer.
    func stop() {
        reconnectTask?.cancel()
        reconnectTask = nil
        lock.lock()
        expectingStop = true
        let stream = self.stream
        let session = self.session
        self.stream = nil
        self.session = nil
        self.tokens = []
        self.latestVideoFrame = nil
        self.lastFrameAt = 0
        self.streamState = .stopped
        lock.unlock()
        stream?.stop()
        session?.stop()
    }

    // MARK: Listeners

    private func handleStreamState(_ state: StreamState) {
        lock.lock()
        streamState = state
        if state == .streaming { retryIndex = 0 }
        let expected = expectingStop
        let shouldRun = scanActive && _glassesModeEnabled
        lock.unlock()

        switch state {
        case .streaming:
            emitStatus("streaming")
        case .paused:
            // Glasses folded / thermal pause: report only, no reconnect
            // churn - the SDK resumes the same stream when it can.
            emitStatus("paused")
        case .waitingForDevice, .starting:
            emitStatus("connecting", detail: String(describing: state))
        case .stopping:
            break
        case .stopped:
            if !expected && shouldRun {
                scheduleReconnect()
            } else {
                emitStatus("stopped")
            }
        }
    }

    private func handleVideoFrame(_ frame: VideoFrame) {
        lock.lock()
        latestVideoFrame = frame
        lastFrameAt = CFAbsoluteTimeGetCurrent()
        lock.unlock()
    }

    /// Unexpected stream drop while the consumer still wants frames: retry
    /// the FULL bring-up (session included - the drop usually means the
    /// device link died) with 2/5/10 s backoff, then give up loudly.
    private func scheduleReconnect() {
        lock.lock()
        let attempt = retryIndex
        retryIndex += 1
        lock.unlock()
        guard attempt < Self.retryDelaysS.count else {
            emitStatus("disconnected")
            return
        }
        let delay = Self.retryDelaysS[attempt]
        emitStatus("reconnecting", detail: "attempt \(attempt + 1) in \(Int(delay)) s")
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard let self, !Task.isCancelled else { return }
            self.lock.lock()
            let stillWanted = self.scanActive && self._glassesModeEnabled
            let savedRetry = self.retryIndex
            self.lock.unlock()
            guard stillWanted else { return }
            self.stop()   // clears expectingStop debris + old session
            self.lock.lock()
            self.expectingStop = false
            self.retryIndex = savedRetry   // stop() must not reset backoff
            self.lock.unlock()
            await self.start()
        }
    }

    // MARK: Frame conversion

    /// Latest glasses frame as a fresh IOSurface-backed portrait 32BGRA
    /// CVPixelBuffer - the exact layout PathScout's pipelines expect
    /// (mirrors GeoFixTracker.latestPortraitBGRAFrame). One CoreImage
    /// render per call; scans poll every ~3 s, negligible.
    func latestPortraitBGRAFrame() -> CVPixelBuffer? {
        lock.lock()
        let frame = latestVideoFrame
        lock.unlock()
        guard let frame else { return nil }

        var image: CIImage?
        if let imageBuffer = CMSampleBufferGetImageBuffer(frame.sampleBuffer) {
            image = CIImage(cvPixelBuffer: imageBuffer)
        } else {
            // .raw should always carry a CVPixelBuffer; fall back through
            // the SDK's UIImage decode and say so once.
            lock.lock()
            let warned = warnedNoImageBuffer
            warnedNoImageBuffer = true
            lock.unlock()
            if !warned {
                NSLog("[Glasses] VideoFrame has no CVImageBuffer; falling back to makeUIImage()")
            }
            if let cg = frame.makeUIImage()?.cgImage {
                image = CIImage(cgImage: cg)
            }
        }
        guard let image else { return nil }

        // TODO(glasses): verify orientation against a MockDeviceKit camera
        // feed. The medium raw stream is documented as portrait (504x896),
        // so no rotation is applied here; add .oriented(...) if the mock
        // run shows the horizon sideways.
        let w = Int(image.extent.width.rounded())
        let h = Int(image.extent.height.rounded())
        guard w > 0, h > 0 else { return nil }
        var out: CVPixelBuffer?
        let attrs = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
            as CFDictionary
        CVPixelBufferCreate(kCFAllocatorDefault, w, h, kCVPixelFormatType_32BGRA,
                            attrs, &out)
        guard let out else { return nil }
        Self.ciContext.render(image, to: out)
        return out
    }

    // MARK: Mock devices (DEBUG only)

    #if DEBUG && canImport(MWDATMockDevice)
    /// Pair a virtual Ray-Ban Meta so the whole pipeline can run without
    /// hardware: connect({mock: true, mockVideoPath?}).
    func enableMock(videoPath: String?) throws {
        let kit = MockDeviceKit.shared
        kit.enable()
        kit.permissions.set(.camera, .granted)
        let glasses = try kit.pairGlasses(model: .rayBanMeta)
        glasses.powerOn()
        glasses.unfold()
        glasses.don()
        if let videoPath, !videoPath.isEmpty {
            glasses.services.camera.setCameraFeed(
                fileURL: URL(fileURLWithPath: videoPath))
        }
        emitStatus("mockPaired")
    }
    #endif

    // MARK: Status

    private func emitStatus(_ state: String, detail: String? = nil) {
        var data: [String: Any] = ["state": state]
        if let detail { data["detail"] = detail }
        onStatus?(data)
    }
}

// MARK: - Capacitor plugin (real)

@objc(MetaGlassesPlugin)
public class MetaGlassesPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MetaGlassesPlugin"
    public let jsName = "MetaGlasses"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "glassesAvailability", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startRegistration",   returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "connect",             returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "disconnect",          returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setGlassesMode",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reregister",          returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        GlassesFrameSource.shared.onStatus = { [weak self] data in
            self?.notifyListeners("glassesStatus", data: data)
        }
    }

    @objc func glassesAvailability(_ call: CAPPluginCall) {
        Task {
            GlassesFrameSource.ensureConfigured()
            let wearables = Wearables.shared
            let registered = wearables.registrationState == .registered
            var permission = "unknown"
            if registered,
               let status = try? await wearables.checkPermissionStatus(.camera) {
                permission = status == .granted ? "granted" : "denied"
            }
            call.resolve([
                "supported": true,
                "registered": registered,
                "permission": permission,
                "state": GlassesFrameSource.shared.stateDescription,
            ])
        }
    }

    @objc func startRegistration(_ call: CAPPluginCall) {
        Task {
            GlassesFrameSource.ensureConfigured()
            do {
                try await Wearables.shared.startRegistration()
                call.resolve([
                    "registered": Wearables.shared.registrationState == .registered
                ])
            } catch {
                call.reject("Registration failed: \(String(describing: error))")
            }
        }
    }

    /// Nuclear option for a wedged Meta AI link: tear down the session,
    /// clear this app's registration, and run the Meta AI approval flow
    /// again from scratch.
    @objc func reregister(_ call: CAPPluginCall) {
        Task {
            GlassesFrameSource.ensureConfigured()
            GlassesFrameSource.shared.stop()
            // Best-effort: unregistration can fail if we never were
            // registered or Meta AI is unreachable -- proceed regardless,
            // startRegistration is what re-establishes the link.
            try? await Wearables.shared.startUnregistration()
            do {
                try await Wearables.shared.startRegistration()
                call.resolve([
                    "registered": Wearables.shared.registrationState == .registered
                ])
            } catch {
                let detail = (error as? LocalizedError)?.errorDescription
                    ?? String(describing: error)
                call.reject("Re-registration failed: \(detail)")
            }
        }
    }

    @objc func connect(_ call: CAPPluginCall) {
        let mock = call.getBool("mock") ?? false
        let mockVideoPath = call.getString("mockVideoPath")
        Task {
            if mock {
                #if DEBUG && canImport(MWDATMockDevice)
                GlassesFrameSource.ensureConfigured()
                do {
                    try GlassesFrameSource.shared.enableMock(videoPath: mockVideoPath)
                } catch {
                    call.reject("Mock pairing failed: \(String(describing: error))")
                    return
                }
                #else
                call.reject("Mock glasses are only available in DEBUG builds.")
                return
                #endif
            }
            switch await GlassesFrameSource.shared.connect() {
            case .ok:
                call.resolve(["connected": true])
            case .needsRegistration:
                call.reject("Glasses are not registered with this app yet.")
            case .permissionDenied:
                call.reject("Camera permission for the glasses was denied.")
            case .failed(let detail):
                call.reject(detail)
            }
        }
    }

    @objc func disconnect(_ call: CAPPluginCall) {
        GlassesFrameSource.shared.stop()
        call.resolve()
    }

    /// Flag only: the camera handoff happens at the next PathScout start()
    /// (the JS side restarts the scan camera when the mode changes).
    @objc func setGlassesMode(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        GlassesFrameSource.shared.glassesModeEnabled = enabled
        if !enabled {
            // Turning the mode off also drops any running stream/session.
            GlassesFrameSource.shared.stop()
        }
        call.resolve(["enabled": enabled])
    }
}

#else  // canImport(MWDATCore) && canImport(MWDATCamera)

// MARK: - Stubs (SPM package absent): same names, so PathScoutPlugin and
// MainViewController compile unconditionally.

final class GlassesFrameSource {
    static let shared = GlassesFrameSource()
    var onStatus: (([String: Any]) -> Void)?
    /// Always false without the SDK: PathScout never elects glasses frames.
    var glassesModeEnabled: Bool { false }
    var isProvidingFrames: Bool { false }
    func latestPortraitBGRAFrame() -> CVPixelBuffer? { nil }
    func setStreamActive(_ active: Bool) {}
    func stop() {}
    static func ensureConfigured() {}
}

@objc(MetaGlassesPlugin)
public class MetaGlassesPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MetaGlassesPlugin"
    public let jsName = "MetaGlasses"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "glassesAvailability", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startRegistration",   returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "connect",             returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "disconnect",          returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setGlassesMode",      returnType: CAPPluginReturnPromise),
    ]

    @objc func glassesAvailability(_ call: CAPPluginCall) {
        call.resolve(["supported": false])
    }

    @objc func startRegistration(_ call: CAPPluginCall) {
        call.reject("Meta glasses support is not included in this build.")
    }

    /// Nuclear option for a wedged Meta AI link: tear down the session,
    /// clear this app's registration, and run the Meta AI approval flow
    /// again from scratch.
    @objc func reregister(_ call: CAPPluginCall) {
        Task {
            GlassesFrameSource.ensureConfigured()
            GlassesFrameSource.shared.stop()
            // Best-effort: unregistration can fail if we never were
            // registered or Meta AI is unreachable -- proceed regardless,
            // startRegistration is what re-establishes the link.
            try? await Wearables.shared.startUnregistration()
            do {
                try await Wearables.shared.startRegistration()
                call.resolve([
                    "registered": Wearables.shared.registrationState == .registered
                ])
            } catch {
                let detail = (error as? LocalizedError)?.errorDescription
                    ?? String(describing: error)
                call.reject("Re-registration failed: \(detail)")
            }
        }
    }

    @objc func connect(_ call: CAPPluginCall) {
        call.reject("Meta glasses support is not included in this build.")
    }

    @objc func disconnect(_ call: CAPPluginCall) {
        call.reject("Meta glasses support is not included in this build.")
    }

    @objc func setGlassesMode(_ call: CAPPluginCall) {
        call.reject("Meta glasses support is not included in this build.")
    }
}

#endif
