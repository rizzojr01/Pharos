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
    /// ONE long-lived selector (Vantage/Aloud pattern): AutoDeviceSelector
    /// elects its active device asynchronously, so it must outlive
    /// individual connect attempts — a freshly created selector always has
    /// activeDevice == nil and createSession throws noEligibleDevice.
    private var _deviceSelector: AutoDeviceSelector?
    private var deviceSelector: AutoDeviceSelector {
        lock.lock()
        defer { lock.unlock() }
        if let s = _deviceSelector { return s }
        let s = AutoDeviceSelector(wearables: Wearables.shared)
        _deviceSelector = s
        return s
    }

    /// True while PathScout's scan loop is the consumer (start()..stop()).
    private var scanActive = false
    /// Set before an intentional stream/session stop so the state listener
    /// doesn't treat it as a drop and reconnect.
    private var expectingStop = false
    /// Watchdog: while the scan consumer wants glasses frames, this loop
    /// checks "am I actually streaming?" every 2 s and rebuilds whatever
    /// layer is broken. Event-chained reconnects proved racy (a .stopped
    /// arriving mid-restart either killed the healthy new stream or never
    /// fired recovery); the supervisor heals any drop regardless of which
    /// event was missed.
    private var superviseTask: Task<Void, Never>?
    private var streamStateAt: CFAbsoluteTime = 0
    /// Watches for the user disconnecting Pharos INSIDE Meta AI: that
    /// invalidates every SDK handle we hold, and only a reset (not an app
    /// restart) should be needed to recover.
    private var registrationToken: (any AnyListenerToken)?
    /// True while OUR OWN reregister flow runs its unregistration step, so
    /// the external-disconnect watcher doesn't fight it.
    private var suppressExternalUnreg = false
    /// In-flight connect: concurrent callers (UI button, visibility retry,
    /// supervisor) join the same attempt instead of racing sessions.
    private var connectTask: Task<ConnectResult, Never>?
    private static let retryDelaysS: [Double] = [2, 5, 10]
    /// Why the last stream drop happened (speakable text from the SDK's
    /// error publisher: thermal, battery, transport...). Cleared when
    /// streaming resumes; rides along on "reconnecting" status events so
    /// the user hears WHY, and NSLog keeps a timestamped trail for field
    /// diagnosis of "random" restarts.
    private var lastDropReason: String?
    /// Set by the errorPublisher; a fatal stream error (e.g.
    /// videoStreamingError when iOS reclaims the hardware video decoder
    /// from a backgrounded app) can arrive with NO state transition — the
    /// stream keeps reporting .streaming while frames are dead forever.
    private var streamFatalError = false

    /// Streaming AND the newest frame is fresher than 2 s (host clock).
    var isProvidingFrames: Bool {
        lock.lock()
        defer { lock.unlock() }
        return streamState == .streaming
            && CFAbsoluteTimeGetCurrent() - lastFrameAt < 2.0
    }

    /// Seconds since the newest frame arrived; nil before the first frame.
    /// PathScout refuses to scan a stale frame (screen-off diagnosis: the
    /// stream can report .streaming while frame delivery has died, which
    /// made scans re-analyze one frozen image — identical guidance every
    /// cycle reads as "no change" to the announce policy, i.e. silence).
    var frameAgeS: Double? {
        lock.lock()
        defer { lock.unlock() }
        guard lastFrameAt > 0 else { return nil }
        return CFAbsoluteTimeGetCurrent() - lastFrameAt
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
    /// True when `Wearables.configure()` threw. Every later SDK entry point
    /// checks this and degrades to "unsupported" instead of touching
    /// `Wearables.shared`, which traps when the toolkit is unconfigured.
    /// That trap is the crash path when the glasses (or Meta AI) are not
    /// present: an availability probe or a glasses-mode restore on launch
    /// would otherwise bring the whole app down.
    private(set) static var configureFailed = false
    /// Idempotent Wearables.configure() (must run before any other SDK
    /// call; AppDelegate invokes this at launch).
    static func ensureConfigured() {
        guard !configuredOnce else { return }
        configuredOnce = true
        do { try Wearables.configure() } catch {
            NSLog("[Glasses] Wearables.configure failed: \(error)")
            configureFailed = true
            return
        }
        shared.watchRegistration()
    }

    /// Speakable reason handed to JS when the toolkit is unusable.
    static let unavailableDetail =
        "Meta glasses support could not start on this phone. Make sure the Meta AI app is installed, then relaunch Pharos."

    /// SDK handles built against a registration die with it. Drop them so
    /// the next connect rebuilds from scratch (the lazy selector accessor
    /// recreates on demand).
    func resetSdkHandles() {
        lock.lock()
        _deviceSelector = nil
        let inFlight = connectTask
        connectTask = nil
        lock.unlock()
        inFlight?.cancel()
    }

    func setSuppressExternalUnreg(_ value: Bool) {
        lock.lock()
        suppressExternalUnreg = value
        lock.unlock()
    }

    /// External-disconnect watcher: if the user removes the Pharos
    /// connection inside Meta AI, registrationState flips underneath us.
    /// Without this, every handle we hold is silently dead and only a full
    /// app restart recovered.
    private func watchRegistration() {
        lock.lock()
        let already = registrationToken != nil
        lock.unlock()
        guard !already else { return }
        let token = Wearables.shared.addRegistrationStateListener { [weak self] state in
            guard let self, state != .registered else { return }
            self.lock.lock()
            let suppressed = self.suppressExternalUnreg
            let wanted = self._glassesModeEnabled
            self.lock.unlock()
            guard !suppressed, wanted else { return }
            self.stop()
            self.resetSdkHandles()
            self.emitStatus("needsRegistration",
                            detail: "Pharos was disconnected in Meta AI.")
        }
        lock.lock()
        registrationToken = token
        lock.unlock()
    }

    // MARK: Consumer gate (PathScout start/stop)

    /// The stream runs only while the scan loop is active AND glasses mode
    /// is enabled. PathScoutPlugin.start() calls setStreamActive(true)
    /// when it elects glasses frames; stop() calls setStreamActive(false).
    func setStreamActive(_ active: Bool) {
        lock.lock()
        scanActive = active
        lock.unlock()
        if active && glassesModeEnabled {
            startSupervision()
        } else if !active {
            stop()
        }
    }

    // MARK: Stream supervision

    /// Streaming (or SDK-paused) with a live stream object, or still inside
    /// a 30 s bring-up grace window.
    private var isStreamHealthy: Bool {
        lock.lock()
        defer { lock.unlock() }
        guard stream != nil else { return false }
        // Fatal error reported without a state transition (screen-off
        // decoder reclaim): rebuild NOW, not after the staleness window.
        if streamFatalError {
            NSLog("[Glasses] stream reported a fatal error — rebuilding")
            return false
        }
        switch streamState {
        case .streaming:
            // ".streaming" in name only: frame delivery can die while the
            // state never transitions (observed screen-off/backgrounded —
            // glasses LED on, zero new frames). Treat a stale frame flow
            // as unhealthy so the supervisor rebuilds the stream instead
            // of letting scans silently chew on one frozen image.
            let now = CFAbsoluteTimeGetCurrent()
            if lastFrameAt > 0, now - lastFrameAt > 10 {
                lastDropReason = "Frames stopped arriving."
                NSLog("[Glasses] state says streaming but newest frame is %.0f s old — rebuilding",
                      now - lastFrameAt)
                return false
            }
            if lastFrameAt == 0, now - streamStateAt > 15 {
                lastDropReason = "The stream started but never delivered a frame."
                NSLog("[Glasses] streaming %.0f s with no first frame — rebuilding",
                      now - streamStateAt)
                return false
            }
            return true
        case .paused:
            return true
        case .stopping, .stopped:
            return false
        default:
            // starting / waitingForDevice: healthy while young.
            return CFAbsoluteTimeGetCurrent() - streamStateAt < 30
        }
    }

    private func startSupervision() {
        // Unconfigured toolkit (no Meta AI / configure() threw): nothing to
        // supervise, and the loop below reads `Wearables.shared`.
        Self.ensureConfigured()
        guard !Self.configureFailed else {
            emitStatus("error", detail: Self.unavailableDetail)
            return
        }
        lock.lock()
        let already = superviseTask != nil
        lock.unlock()
        guard !already else { return }
        let task = Task { [weak self] in
            var failures = 0
            while !Task.isCancelled {
                guard let self else { return }
                self.lock.lock()
                let wanted = self.scanActive && self._glassesModeEnabled
                self.lock.unlock()
                guard wanted else { break }
                // Registration revoked (e.g. disconnected inside Meta AI):
                // retrying is hopeless until the user re-registers. Report
                // and stop supervising; setup restarts the pipeline.
                if Wearables.shared.registrationState != .registered {
                    self.emitStatus("needsRegistration")
                    break
                }
                if self.isStreamHealthy {
                    failures = 0
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    continue
                }
                if failures > 0 {
                    let delay = Self.retryDelaysS[min(failures - 1, Self.retryDelaysS.count - 1)]
                    self.lock.lock()
                    let reason = self.lastDropReason
                    self.lock.unlock()
                    self.emitStatus("reconnecting",
                                    detail: "retrying in \(Int(delay)) s",
                                    reason: reason)
                    try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                    if Task.isCancelled { return }
                }
                failures += 1
                self.stop(keepSupervision: true)
                await self.start()
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
            if let self {
                self.lock.lock()
                self.superviseTask = nil
                self.lock.unlock()
            }
        }
        lock.lock()
        superviseTask = task
        lock.unlock()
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

    /// Poll `cond` until true or `timeout` seconds of RUNTIME elapse.
    /// Runtime = foreground time, plus background time while the
    /// navigation keep-alive (background location watch) holds the process
    /// awake — a pocketed-phone reconnect must tick its timeouts even with
    /// the screen off. Plain background time (Meta AI approval flow
    /// bounces the app out mid-connect) still doesn't count: a wall-clock
    /// deadline would expire while the user reads the approval screen —
    /// the connect attempt then wakes up already dead. Polling (not
    /// AsyncStream iteration) because SDK streams don't replay the current
    /// value -- subscribe-after-transition would hang forever.
    private func waitFor(
        _ timeout: Double, stepMs: UInt64 = 300, _ cond: () -> Bool
    ) async -> Bool {
        var remainingMs = timeout * 1000
        while !cond() {
            if remainingMs <= 0 || Task.isCancelled { return false }
            try? await Task.sleep(nanoseconds: stepMs * 1_000_000)
            let active = await MainActor.run {
                UIApplication.shared.applicationState == .active
            }
            if active || BackgroundLocationPlugin.keepAliveActive {
                remainingMs -= Double(stepMs)
            }
        }
        return true
    }

    /// Registration + permission + device session, but no stream: safe to
    /// call from the UI "connect" button before any scan runs. Concurrent
    /// callers join the in-flight attempt (dedupe) instead of racing.
    @discardableResult
    func connect() async -> ConnectResult {
        lock.lock()
        if let inFlight = connectTask {
            lock.unlock()
            return await inFlight.value
        }
        let task = Task { await self.connectOnce() }
        connectTask = task
        lock.unlock()
        let result = await task.value
        lock.lock()
        connectTask = nil
        lock.unlock()
        return result
    }

    /// One tolerant pass -- every stage that races an async Meta AI
    /// round-trip (state sync, approval return, permission grant,
    /// Bluetooth accessory link) waits (in foreground time) instead of
    /// failing.
    private func connectOnce() async -> ConnectResult {
        Self.ensureConfigured()
        guard !Self.configureFailed else {
            emitStatus("error", detail: Self.unavailableDetail)
            return .failed(Self.unavailableDetail)
        }
        let wearables = Wearables.shared

        // 1. Registration. Right after the user approves in Meta AI and
        // returns, handleUrl is still processing -- the state lags a few
        // seconds behind. Wait before concluding "not registered".
        if wearables.registrationState != .registered {
            emitStatus("connecting", detail: "Finishing registration")
            _ = await waitFor(10) { wearables.registrationState == .registered }
        }
        guard wearables.registrationState == .registered else {
            emitStatus("needsRegistration")
            return .needsRegistration
        }

        // 2. Device sync. The list syncs from Meta AI asynchronously --
        // right after launch or a fresh approval it is EMPTY for a few
        // seconds, and permission calls throw .noDevice against an empty
        // registry.
        if wearables.devices.isEmpty {
            emitStatus("waitingForDevice")
            _ = await waitFor(12, stepMs: 500) { !wearables.devices.isEmpty }
        }
        guard !wearables.devices.isEmpty else {
            let detail = "No glasses found. Open Meta AI and make sure your glasses show as connected, then try again."
            emitStatus("error", detail: detail)
            return .failed(detail)
        }

        // 3. Eligibility. A listed device can still be ineligible for a
        // session: firmware too old, or the Bluetooth accessory link not
        // up yet (folded / asleep glasses report .disconnected). Surfacing
        // these here beats the SDK's bare "No eligible device available".
        if let id = wearables.devices.first,
           let device = wearables.deviceForIdentifier(id) {
            switch device.compatibility() {
            case .deviceUpdateRequired:
                let detail = "Your glasses need a software update. Opening the update screen in Meta AI -- install it, then try again."
                emitStatus("error", detail: detail)
                Task { try? await wearables.openFirmwareUpdate() }
                return .failed(detail)
            case .sdkUpdateRequired:
                let detail = "These glasses need a newer version of Pharos. Please update the app."
                emitStatus("error", detail: detail)
                return .failed(detail)
            case .compatible, .undefined:
                break
            }
            if device.linkState != .connected {
                emitStatus("waitingForDevice", detail: "Waking up the glasses")
                _ = await waitFor(20, stepMs: 500) { device.linkState == .connected }
            }
            guard device.linkState == .connected else {
                let detail = "\(device.nameOrId()) is paired but not reachable. Make sure the glasses are unfolded, charged, and connected in Meta AI, then try again."
                emitStatus("error", detail: detail)
                return .failed(detail)
            }
        }

        // 3b. Selector election. createSession is only legal once the
        // (long-lived) AutoDeviceSelector has picked its active device,
        // which happens asynchronously after the link comes up.
        let selector = deviceSelector
        if selector.activeDevice == nil {
            emitStatus("waitingForDevice", detail: "Choosing the glasses")
            _ = await waitFor(15, stepMs: 250) { selector.activeDevice != nil }
        }
        guard selector.activeDevice != nil else {
            let detail = "The glasses are not ready for a connection. Make sure they are unfolded, worn, and connected in Meta AI, then try again."
            emitStatus("error", detail: detail)
            return .failed(detail)
        }

        // 4. Camera permission. The grant UI lives in Meta AI, so the app
        // backgrounds mid-request; the SDK can time the round-trip out
        // even though the user granted. Re-check before giving up.
        do {
            var status = try await wearables.checkPermissionStatus(.camera)
            if status != .granted {
                emitStatus("connecting", detail: "Asking for camera permission in Meta AI")
                do {
                    status = try await wearables.requestPermission(.camera)
                } catch {
                    guard (error as? PermissionError) == .requestTimeout else { throw error }
                    // The user likely granted while we were backgrounded and
                    // the round-trip clock expired. Poll the actual status
                    // (foreground time only, same reasoning as waitFor).
                    var remaining = 8.0
                    repeat {
                        try? await Task.sleep(nanoseconds: 1_000_000_000)
                        let active = await MainActor.run {
                            UIApplication.shared.applicationState == .active
                        }
                        if active { remaining -= 1 }
                        status = (try? await wearables.checkPermissionStatus(.camera)) ?? status
                    } while status != .granted && remaining > 0
                }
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

        // 5. Session.
        do {
            try await ensureSessionStarted()
            emitStatus("connected")
            return .ok
        } catch {
            let detail = Self.describeSessionError(error)
            emitStatus("error", detail: detail)
            if (error as? DeviceSessionError) == .datAppOnTheGlassesUpdateRequired {
                Task { try? await wearables.openDATGlassesAppUpdate() }
            }
            return .failed(detail)
        }
    }

    /// Friendly, speakable text for session bring-up failures.
    private static func describeSessionError(_ error: Error) -> String {
        guard let se = error as? DeviceSessionError else {
            return (error as? LocalizedError)?.errorDescription
                ?? String(describing: error)
        }
        switch se {
        case .noEligibleDevice:
            return "The glasses are not ready for a connection. Make sure they are unfolded, worn, and connected in Meta AI, then try again."
        case .datAppOnTheGlassesUpdateRequired:
            return "Your glasses need a software update before Pharos can connect. Opening Meta AI."
        case .thermalCritical, .thermalEmergency:
            return "The glasses are too hot to stream right now. Let them cool down and try again."
        case .batteryCritical:
            return "The glasses battery is too low to stream. Charge them and try again."
        case .peakPowerShutdown:
            return "The glasses shut the camera down to save power. Try again in a moment."
        default:
            return se.description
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
            // Transient failures around session creation: .noEligibleDevice
            // while the accessory link is still settling, and
            // .sessionAlreadyExists right after a quick off/on toggle
            // (the SDK tears the old session down asynchronously). Retry a
            // few times before surfacing the error.
            var created: DeviceSession?
            var lastError: Error = GlassesError.sessionStopped
            for attempt in 0..<4 {
                if attempt > 0 {
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
                do {
                    created = try Wearables.shared.createSession(deviceSelector: deviceSelector)
                    break
                } catch {
                    let se = error as? DeviceSessionError
                    guard se == .noEligibleDevice || se == .sessionAlreadyExists else {
                        throw error
                    }
                    lastError = error
                }
            }
            guard let created else { throw lastError }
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
            guard let self else { return }
            // THE drop-reason capture: log the raw SDK error (field
            // diagnosis of "random" restarts) and keep a speakable form
            // for the supervisor's "reconnecting" announcement.
            let raw = String(describing: error)
            let speakable = Self.describeSessionError(error)
            NSLog("[Glasses] stream error: %@", raw)
            self.lock.lock()
            self.lastDropReason = speakable
            self.streamFatalError = true
            self.lock.unlock()
            self.emitStatus("error", detail: speakable)
        })

        lock.lock()
        self.stream = stream
        self.tokens = toks          // retained; dropping them unsubscribes
        self.expectingStop = false
        lock.unlock()

        stream.start()
    }

    /// Tear everything down: stream, session, listener tokens, buffer.
    /// `keepSupervision: true` is the supervisor's own teardown-before-
    /// rebuild -- it must not cancel itself.
    func stop(keepSupervision: Bool = false) {
        if !keepSupervision {
            lock.lock()
            let task = superviseTask
            superviseTask = nil
            lock.unlock()
            task?.cancel()
        }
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
        self.streamFatalError = false
        lock.unlock()
        stream?.stop()
        session?.stop()
    }

    // MARK: Listeners

    private func handleStreamState(_ state: StreamState) {
        lock.lock()
        let previous = streamState
        streamState = state
        streamStateAt = CFAbsoluteTimeGetCurrent()
        let expected = expectingStop
        if state == .streaming {
            lastDropReason = nil
            streamFatalError = false
        }
        let reason = lastDropReason
        lock.unlock()

        // Timestamped state trail: correlating these lines with the error
        // log above is how a "random crash" gets attributed (thermal vs
        // battery vs Wi-Fi drop vs supervisor churn).
        NSLog("[Glasses] stream %@ -> %@%@",
              String(describing: previous), String(describing: state),
              expected ? " (expected)" : "")
        if state == .stopped, !expected {
            NSLog("[Glasses] unexpected stream drop; last error: %@",
                  reason ?? "none reported")
        }

        // Status reporting only -- RECOVERY is the supervisor's job (it
        // notices any unhealthy state within 2 s and rebuilds; reacting to
        // individual events here proved racy).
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
            if expected { emitStatus("stopped") }
            // Unexpected drop: stay quiet; the supervisor emits
            // "reconnecting" with its retry cadence.
        }
    }

    private func handleVideoFrame(_ frame: VideoFrame) {
        lock.lock()
        latestVideoFrame = frame
        lastFrameAt = CFAbsoluteTimeGetCurrent()
        lock.unlock()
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

    private func emitStatus(_ state: String, detail: String? = nil,
                            reason: String? = nil) {
        var data: [String: Any] = ["state": state]
        if let detail { data["detail"] = detail }
        if let reason { data["reason"] = reason }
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
            // Unconfigured toolkit: report "not supported" so the JS side
            // hides the glasses UI, exactly like a build without the SDK.
            // (`Wearables.shared` would trap here.)
            guard !GlassesFrameSource.configureFailed else {
                call.resolve(["supported": false, "state": "error",
                              "detail": GlassesFrameSource.unavailableDetail])
                return
            }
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
            guard !GlassesFrameSource.configureFailed else {
                call.reject(GlassesFrameSource.unavailableDetail)
                return
            }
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
    /// again from scratch. Also the recovery for a Meta AI-side
    /// disconnect: every SDK handle we hold died with the registration,
    /// so reset them all (this is what an app restart used to do).
    @objc func reregister(_ call: CAPPluginCall) {
        Task {
            GlassesFrameSource.ensureConfigured()
            guard !GlassesFrameSource.configureFailed else {
                call.reject(GlassesFrameSource.unavailableDetail)
                return
            }
            GlassesFrameSource.shared.setSuppressExternalUnreg(true)
            defer { GlassesFrameSource.shared.setSuppressExternalUnreg(false) }
            GlassesFrameSource.shared.stop()
            GlassesFrameSource.shared.resetSdkHandles()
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
    var frameAgeS: Double? { nil }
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
