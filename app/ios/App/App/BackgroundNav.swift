//
//  BackgroundNav.swift
//
//  Screen-off navigation support: the two native services that must keep
//  working when the phone is locked or the app is backgrounded, where the
//  WKWebView's JS/speechSynthesis/Capacitor-Geolocation stack goes dark.
//
//  1. BackgroundLocationPlugin - a CLLocationManager configured for
//     continuous background updates (`location` UIBackgroundMode +
//     allowsBackgroundLocationUpdates). While it runs, iOS keeps the whole
//     process alive, which also keeps the glasses stream supervisor and
//     the webview guidance loop executing with the screen off. Location
//     fixes are forwarded to JS as "location" events (sensors.ts prefers
//     this plugin over Capacitor Geolocation when available). The same
//     manager also streams compass fixes as "heading" events, because
//     WebKit's deviceorientation goes silent whenever the page is hidden.
//
//     Test mode (plan.md T1.3): startTestLog/stopTestLog record EVERY
//     CLLocation (each one in a batched delivery, all fields), every
//     CLHeading and optionally 50 Hz device motion to files under
//     Documents/PharosTestLogs/<session>/, written natively before any JS
//     logic so no fix can be missed. With no test log open, behavior is
//     exactly as before (only `locations.last` is forwarded).
//
//  2. NativeSpeechPlugin - AVSpeechSynthesizer on a .playback audio
//     session. WebKit speechSynthesis is tied to the webview's visible
//     lifecycle and falls silent when the screen locks; native TTS +
//     the `audio` background mode keeps callouts speaking. a11y.ts routes
//     announce() through this when available, with speechSynthesis as the
//     web fallback.
//

import AVFoundation
import Capacitor
import CoreLocation
import CoreMotion
import Foundation
import UIKit

// MARK: - Background location

@objc(BackgroundLocationPlugin)
public class BackgroundLocationPlugin: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {
    public let identifier = "BackgroundLocationPlugin"
    public let jsName = "BackgroundLocation"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start",     returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startTestLog",  returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopTestLog",   returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "testLogStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "testLogInfo",   returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareSession",  returnType: CAPPluginReturnPromise),
    ]

    /// Test-mode raw logger (nil when no test log is open). Main thread only.
    private var testLog: TestLogWriter?
    /// Fixes delivered by CoreLocation while the test log is open, counted
    /// before writing, so CP1 can check written == received.
    private var testLogReceived = 0
    /// Last real fix (debug batch injection starts from it).
    private var lastLocation: CLLocation?

    /// True while the background keep-alive watch runs (i.e. a navigation
    /// session is live). Other subsystems (GlassesFrameSource.waitFor)
    /// read this to treat background time as real runtime: with the
    /// location watch active the process is NOT suspended, so timeouts
    /// should keep ticking even when the screen is off.
    private static let keepAliveLock = NSLock()
    private static var _keepAliveActive = false
    static var keepAliveActive: Bool {
        keepAliveLock.lock()
        defer { keepAliveLock.unlock() }
        return _keepAliveActive
    }
    private static func setKeepAlive(_ v: Bool) {
        keepAliveLock.lock()
        _keepAliveActive = v
        keepAliveLock.unlock()
    }

    private var manager: CLLocationManager?
    /// Pending start() call while we wait for a notDetermined -> granted
    /// authorization transition (JS normally pre-authorizes via the
    /// Capacitor Geolocation permission flow, so this is a fallback).
    private var pendingStart: CAPPluginCall?

    /// Device-posture sampling for the compass gate (Soundscape's rule):
    /// CLHeading is referenced to the device's portrait top edge, so it
    /// only measures the FACING direction when the phone is roughly flat.
    /// Pocketed (vertical, arbitrary spin) it reports the phone's lean,
    /// ~180 deg off when upside down. Each heading event carries a "flat"
    /// flag so the JS policy can decide what to trust; sampled at 2 Hz
    /// like Soundscape's DeviceMotionManager, same |roll|,|pitch| < 0.5
    /// rad (~28 deg) definition of flat. CoreMotion keeps delivering in
    /// the background while the location watch holds the process alive.
    private let motion = CMMotionManager()
    private var lastIsFlat = false
    /// Screen-normal tilt from vertical, degrees: 0 = lying face up,
    /// ~40 = held in front to read, 90 = upright / pocketed, 180 = face
    /// down. `flat` (< ~28 deg) rejected the ordinary reading posture, so
    /// the compass was discarded whenever the walker held the phone up to
    /// use it and the beacon froze at the last heading (field report:
    /// "stuck straight ahead" while the on-screen compass kept turning).
    /// JS gates on this with headingPolicy.HANDHELD_MAX_TILT_DEG.
    private var lastTiltDeg: Double = 90
    private var lastMotionAtMs: Double = 0

    @objc func available(_ call: CAPPluginCall) {
        call.resolve(["available": true])
    }

    @objc func start(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            let m = manager ?? {
                let m = CLLocationManager()
                m.delegate = self
                manager = m
                return m
            }()
            switch m.authorizationStatus {
            case .notDetermined:
                pendingStart = call
                m.requestWhenInUseAuthorization()
                return
            case .denied, .restricted:
                call.reject("Location permission denied")
                return
            default:
                break
            }
            beginUpdates(m)
            call.resolve()
        }
    }

    private func beginUpdates(_ m: CLLocationManager) {
        m.desiredAccuracy = kCLLocationAccuracyBestForNavigation
        m.distanceFilter = kCLDistanceFilterNone
        m.activityType = .fitness
        // The two lines that make screen-off navigation possible: keep
        // delivering fixes (and keep the process alive) in background.
        // Legal with When-In-Use auth as long as the watch starts in the
        // foreground and the blue indicator is shown.
        m.allowsBackgroundLocationUpdates = true
        m.pausesLocationUpdatesAutomatically = false
        m.showsBackgroundLocationIndicator = true
        m.startUpdatingLocation()
        // Native compass: WebKit stops delivering deviceorientation events
        // the moment the page is hidden, so with the screen off the JS
        // heading (and with it beacon pan/pitch) froze at its last value.
        // CLLocationManager heading updates keep flowing in the background
        // while a location watch is active; sensors.ts prefers these
        // "heading" events over the webview compass whenever they're fresh.
        if CLLocationManager.headingAvailable() {
            m.headingFilter = 2 // degrees; ~compass-rate without event spam
            m.startUpdatingHeading()
        }
        if motion.isDeviceMotionAvailable && !motion.isDeviceMotionActive {
            startMotion(logging: testLog?.motionEnabled == true)
        }
        Self.setKeepAlive(true)
        NSLog("[BgLoc] background location watch started")
    }

    /// Device motion: 2 Hz for the posture flag (production), or 50 Hz when
    /// a test log records motion (posture is still updated from the same
    /// samples). Call on the main thread.
    private func startMotion(logging: Bool) {
        guard motion.isDeviceMotionAvailable else { return }
        if motion.isDeviceMotionActive { motion.stopDeviceMotionUpdates() }
        motion.deviceMotionUpdateInterval = logging ? 1.0 / 50.0 : 0.5
        let log = logging ? testLog : nil
        let handler: CMDeviceMotionHandler = { [weak self] dm, _ in
            guard let self, let dm else { return }
            self.applyPosture(dm)
            log?.motion(dm)
        }
        if logging {
            motion.startDeviceMotionUpdates(using: .xMagneticNorthZVertical, to: OperationQueue(), withHandler: handler)
        } else {
            motion.startDeviceMotionUpdates(to: OperationQueue(), withHandler: handler)
        }
    }

    private func applyPosture(_ dm: CMDeviceMotion) {
        let att = dm.attitude
        lastIsFlat = abs(att.roll) < 0.5 && abs(att.pitch) < 0.5
        // Gravity is (0, 0, -1) g lying face up; the angle between
        // the screen normal and "up" is acos(-gz / |g|).
        let g = dm.gravity
        let mag = (g.x * g.x + g.y * g.y + g.z * g.z).squareRoot()
        if mag > 0.1 {
            let c = max(-1.0, min(1.0, -g.z / mag))
            lastTiltDeg = acos(c) * 180 / .pi
        }
        lastMotionAtMs = Date().timeIntervalSince1970 * 1000
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            manager?.stopUpdatingLocation()
            manager?.stopUpdatingHeading()
            manager?.allowsBackgroundLocationUpdates = false
            motion.stopDeviceMotionUpdates()
            Self.setKeepAlive(false)
            NSLog("[BgLoc] background location watch stopped")
            call.resolve()
        }
    }

    public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard let call = pendingStart else { return }
        switch manager.authorizationStatus {
        case .notDetermined:
            return // still deciding
        case .denied, .restricted:
            pendingStart = nil
            call.reject("Location permission denied")
        default:
            pendingStart = nil
            beginUpdates(manager)
            call.resolve()
        }
    }

    public func locationManager(_ manager: CLLocationManager,
                                didUpdateLocations locations: [CLLocation]) {
        if let log = testLog {
            // Test mode: every location in the delivery, in order.
            let appState = Self.appStateName()
            for (i, loc) in locations.enumerated() {
                testLogReceived += 1
                let rec = log.gps(loc, batchIndex: i, batchSize: locations.count, appState: appState)
                notifyListeners("location", data: rec.jsData)
            }
            if let last = locations.last { lastLocation = last }
            return
        }
        guard let loc = locations.last else { return }
        lastLocation = loc
        var data: [String: Any] = [
            "latitude": loc.coordinate.latitude,
            "longitude": loc.coordinate.longitude,
            "accuracy": loc.horizontalAccuracy,
            "timestamp": loc.timestamp.timeIntervalSince1970 * 1000,
        ]
        // CoreLocation encodes "unknown" as negative values; JS expects null.
        if loc.speed >= 0 { data["speed"] = loc.speed }
        if loc.course >= 0 { data["course"] = loc.course }
        notifyListeners("location", data: data)
    }

    public func locationManager(_ manager: CLLocationManager,
                                didUpdateHeading newHeading: CLHeading) {
        if let log = testLog {
            let fresh = Date().timeIntervalSince1970 * 1000 - lastMotionAtMs < 5000
            log.heading(newHeading, flat: fresh ? lastIsFlat : nil, tiltDeg: fresh ? lastTiltDeg : nil)
        }
        // Prefer true north (needs location, which this manager has);
        // CoreLocation encodes "invalid" as negative values.
        let h = newHeading.trueHeading >= 0
            ? newHeading.trueHeading : newHeading.magneticHeading
        guard h >= 0 else { return }
        var data: [String: Any] = [
            "headingDeg": h,
            "accuracy": newHeading.headingAccuracy,
            "timestamp": newHeading.timestamp.timeIntervalSince1970 * 1000,
        ]
        // Posture flag rides on each heading fix; omitted when the motion
        // sample is missing/stale so JS keeps today's behavior (trust).
        if Date().timeIntervalSince1970 * 1000 - lastMotionAtMs < 5000 {
            data["flat"] = lastIsFlat
            data["tiltDeg"] = lastTiltDeg
        }
        notifyListeners("heading", data: data)
    }

    public func locationManager(_ manager: CLLocationManager,
                                didFailWithError error: Error) {
        notifyListeners("locationError",
                        data: ["message": error.localizedDescription])
    }

    // MARK: Test-mode raw logger (plan.md T1.3)

    static func appStateName() -> String {
        switch UIApplication.shared.applicationState {
        case .active: return "active"
        case .inactive: return "inactive"
        case .background: return "background"
        @unknown default: return "unknown"
        }
    }

    /// Session folder names come from JS; allow plain names only.
    static func safeDirName(_ s: String) -> Bool {
        return !s.isEmpty && s.count <= 120 && !s.contains("..")
            && s.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil
    }

    @objc func startTestLog(_ call: CAPPluginCall) {
        guard let dir = call.getString("dir"), Self.safeDirName(dir) else {
            call.reject("startTestLog needs a plain folder name in `dir`")
            return
        }
        let wantMotion = call.getBool("motion") ?? false
        DispatchQueue.main.async { [self] in
            if testLog != nil {
                call.reject("a test log is already open")
                return
            }
            do {
                let w = try TestLogWriter(dir: dir, motion: wantMotion && motion.isDeviceMotionAvailable)
                testLog = w
                testLogReceived = 0
                if w.motionEnabled { startMotion(logging: true) }
                NSLog("[TestLog] started \(dir) motion=\(w.motionEnabled)")
                call.resolve(["dir": dir, "motion": w.motionEnabled])
            } catch {
                call.reject("could not open test log: \(error.localizedDescription)")
            }
        }
    }

    @objc func stopTestLog(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            guard let w = testLog else {
                call.resolve(["open": false])
                return
            }
            testLog = nil
            if w.motionEnabled {
                // Back to the production posture sampling while navigation
                // is still running, else off.
                if Self.keepAliveActive { startMotion(logging: false) } else { motion.stopDeviceMotionUpdates() }
            }
            var status = w.close()
            status["received"] = testLogReceived
            status["open"] = false
            NSLog("[TestLog] stopped \(status)")
            call.resolve(status)
        }
    }

    @objc func testLogStatus(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            guard let w = testLog else {
                call.resolve(["open": false, "received": testLogReceived])
                return
            }
            var status = w.status()
            status["received"] = testLogReceived
            status["open"] = true
            call.resolve(status)
        }
    }

    /// Extra files for a share zip: `_plans/<name>` or `_net/<name>` only.
    static func safeExtraPath(_ s: String) -> Bool {
        return !s.contains("..")
            && s.range(of: "^_(plans|net)/[A-Za-z0-9._-]+$", options: .regularExpression) != nil
    }

    /// Share one test session (plan.md T1.10): zip the session folder plus
    /// the plan / network files it references (`extras`, paths under
    /// PharosTestLogs) and open the share sheet (AirDrop, Drive, Save to
    /// Files, ...). `present:false` only builds the zip (Simulator tests).
    /// Resolves once the sheet is shown, with the zip's path and size.
    @objc func shareSession(_ call: CAPPluginCall) {
        guard let dir = call.getString("dir"), Self.safeDirName(dir) else {
            call.reject("shareSession needs a plain folder name in `dir`")
            return
        }
        let extras = (call.getArray("extras", String.self) ?? []).filter(Self.safeExtraPath)
        let present = call.getBool("present") ?? true
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            do {
                let out = try SessionExporter.zip(dir: dir, extras: extras)
                DispatchQueue.main.async {
                    var presented = false
                    if present, let vc = self?.bridge?.viewController {
                        let sheet = UIActivityViewController(activityItems: [out.zip], applicationActivities: nil)
                        // iPad: a popover needs an anchor.
                        sheet.popoverPresentationController?.sourceView = vc.view
                        sheet.popoverPresentationController?.sourceRect =
                            CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.midY, width: 0, height: 0)
                        vc.present(sheet, animated: true)
                        presented = true
                    }
                    call.resolve([
                        "zip": out.zip.path,
                        "bytes": out.bytes,
                        "files": out.files,
                        "presented": presented,
                    ])
                }
            } catch {
                call.reject("could not export \(dir): \(error.localizedDescription)")
            }
        }
    }

    @objc func testLogInfo(_ call: CAPPluginCall) {
        var free: Int64 = -1
        if let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
           let v = try? docs.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
           let cap = v.volumeAvailableCapacityForImportantUsage {
            free = cap
        }
        let env = ProcessInfo.processInfo.environment
        var sysinfo = utsname()
        uname(&sysinfo)
        let machine = withUnsafePointer(to: &sysinfo.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) }
        }
        let info = Bundle.main.infoDictionary ?? [:]
        call.resolve([
            "model": env["SIMULATOR_MODEL_IDENTIFIER"] ?? machine,
            "simulator": env["SIMULATOR_MODEL_IDENTIFIER"] != nil,
            "iosVersion": UIDevice.current.systemVersion,
            "appVersion": info["CFBundleShortVersionString"] as? String ?? "",
            "build": info["CFBundleVersion"] as? String ?? "",
            "freeBytes": free,
        ])
    }

    #if DEBUG
    /// The live instance, for the Simulator driver (debug builds only).
    static weak var debugInstance: BackgroundLocationPlugin?
    override public func load() { Self.debugInstance = self }

    /// Simulator driver `inject-batch` (plan.md T0.3/CP1): deliver `n`
    /// synthetic fixes in ONE didUpdateLocations call -- the way iOS batches
    /// fixes when the app is busy or the screen is locked. They are spaced
    /// 0.2 s apart after the last real fix (so time never runs backwards
    /// against the next 1 Hz playback fix) and ~0.5 m apart northwards.
    func debugInjectBatch(_ n: Int) {
        DispatchQueue.main.async { [self] in
            guard let m = manager, let base = lastLocation else {
                NSLog("[TestLog] inject-batch skipped: no location yet")
                return
            }
            let count = max(1, min(n, 50))
            var locs: [CLLocation] = []
            for i in 0..<count {
                locs.append(CLLocation(
                    coordinate: CLLocationCoordinate2D(
                        latitude: base.coordinate.latitude + Double(i) * 0.000005,
                        longitude: base.coordinate.longitude),
                    altitude: base.altitude,
                    horizontalAccuracy: base.horizontalAccuracy,
                    verticalAccuracy: base.verticalAccuracy,
                    course: base.course,
                    speed: base.speed,
                    timestamp: base.timestamp.addingTimeInterval(Double(i + 1) * 0.2)))
            }
            locationManager(m, didUpdateLocations: locs)
        }
    }
    #endif
}

// MARK: - Test-mode session writer

/// Writes one test-mode session's native streams (plan.md T1.3):
///   gps.jsonl      every CLLocation, all fields (schema in plan.md)
///   heading.jsonl  every CLHeading, with raw magnetometer x/y/z
///   motion.csv     CMDeviceMotion at 50 Hz (only when requested and available)
/// Lines are buffered and appended on a serial queue -- every 5 GPS records,
/// every 5 s, and when the app resigns active / enters background /
/// terminates -- so a crash or kill loses at most a few seconds. Only whole
/// lines are ever written.
final class TestLogWriter {
    struct GpsRecord { let jsData: [String: Any] }

    static let flushEveryGps = 5
    static let flushIntervalS = 5.0
    static let motionHeader = "t,uax,uay,uaz,gx,gy,gz,rrx,rry,rrz,qw,qx,qy,qz,mx,my,mz,magAcc\n"

    let motionEnabled: Bool
    private let queue = DispatchQueue(label: "org.pharos.testlog")
    private let gpsHandle: FileHandle
    private let headingHandle: FileHandle
    private let motionHandle: FileHandle?
    private var gpsBuf = Data()
    private var headingBuf = Data()
    private var motionBuf = Data()
    private var pendingGps = 0
    /// Last seq handed out (main thread only).
    private var nextSeq = 0
    /// Last seq buffered (queue only).
    private var seq = 0
    private var fixes = 0
    private var headings = 0
    private var motionRows = 0
    private var bytes = 0
    private var lastFixT: Double?
    private var longestGapMs: Double = 0
    private var timer: DispatchSourceTimer?
    private var observers: [NSObjectProtocol] = []
    private var closed = false

    init(dir: String, motion: Bool) throws {
        let fm = FileManager.default
        guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else {
            throw NSError(domain: "TestLog", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "no Documents folder"])
        }
        let folder = docs.appendingPathComponent("PharosTestLogs").appendingPathComponent(dir)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        func open(_ name: String, header: String? = nil) throws -> FileHandle {
            let url = folder.appendingPathComponent(name)
            if !fm.fileExists(atPath: url.path) {
                fm.createFile(atPath: url.path, contents: header.map { Data($0.utf8) })
            }
            let h = try FileHandle(forWritingTo: url)
            try h.seekToEnd()
            return h
        }
        gpsHandle = try open("gps.jsonl")
        headingHandle = try open("heading.jsonl")
        motionEnabled = motion
        motionHandle = motion ? try open("motion.csv", header: Self.motionHeader) : nil

        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + Self.flushIntervalS, repeating: Self.flushIntervalS)
        t.setEventHandler { [weak self] in self?.flushLocked() }
        t.resume()
        timer = t

        let nc = NotificationCenter.default
        for name in [UIApplication.willResignActiveNotification,
                     UIApplication.didEnterBackgroundNotification,
                     UIApplication.willTerminateNotification] {
            observers.append(nc.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                guard let self else { return }
                self.queue.sync { self.flushLocked() }
            })
        }
    }

    private static func ms(_ d: Date) -> Double { (d.timeIntervalSince1970 * 1000).rounded() }

    private static func line(_ obj: [String: Any]) -> Data? {
        guard var d = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else {
            return nil
        }
        d.append(0x0A)
        return d
    }

    /// Record one fix; returns the payload forwarded to JS. Called on the
    /// main thread (CLLocationManager delegate), in delivery order.
    func gps(_ loc: CLLocation, batchIndex: Int, batchSize: Int, appState: String) -> GpsRecord {
        let rx = Self.ms(Date())
        let t = Self.ms(loc.timestamp)
        var rec: [String: Any] = [
            "t": t, "rx": rx,
            "lat": loc.coordinate.latitude, "lon": loc.coordinate.longitude,
            "hAcc": loc.horizontalAccuracy,
            "alt": loc.altitude, "vAcc": loc.verticalAccuracy,
            "spd": loc.speed, "spdAcc": loc.speedAccuracy,
            "crs": loc.course, "crsAcc": loc.courseAccuracy,
            "floor": loc.floor.map { $0.level as Any } ?? NSNull(),
            "batch": [batchIndex, batchSize],
            "app": appState,
        ]
        if #available(iOS 15.0, *) {
            rec["altEll"] = loc.ellipsoidalAltitude
            rec["sim"] = loc.sourceInformation.map { $0.isSimulatedBySoftware as Any } ?? NSNull()
            rec["acc"] = loc.sourceInformation.map { $0.isProducedByAccessory as Any } ?? NSNull()
        }
        // seq is assigned here, on the delegate (main) thread, so it follows
        // delivery order; encoding, buffering and disk I/O run on `queue`
        // and never block the location callback.
        nextSeq += 1
        let assigned = nextSeq
        rec["seq"] = assigned
        queue.async { [self] in
            seq = assigned
            if let d = Self.line(rec) {
                gpsBuf.append(d)
                fixes += 1
                pendingGps += 1
            } else {
                NSLog("[TestLog] could not encode fix seq \(assigned)")
            }
            if let last = lastFixT { longestGapMs = max(longestGapMs, t - last) }
            lastFixT = t
            if pendingGps >= Self.flushEveryGps { flushLocked() }
        }
        // JS payload: today's fields with the same meaning (unknown
        // speed/course omitted, as before) plus the raw extras and seq.
        var js: [String: Any] = [
            "latitude": loc.coordinate.latitude,
            "longitude": loc.coordinate.longitude,
            "accuracy": loc.horizontalAccuracy,
            "timestamp": loc.timestamp.timeIntervalSince1970 * 1000,
            "seq": assigned, "rx": rx,
            "altitude": loc.altitude, "verticalAccuracy": loc.verticalAccuracy,
            "speedAccuracy": loc.speedAccuracy, "courseAccuracy": loc.courseAccuracy,
            "batchIndex": batchIndex, "batchSize": batchSize, "appState": appState,
        ]
        if loc.speed >= 0 { js["speed"] = loc.speed }
        if loc.course >= 0 { js["course"] = loc.course }
        return GpsRecord(jsData: js)
    }

    func heading(_ h: CLHeading, flat: Bool?, tiltDeg: Double?) {
        var rec: [String: Any] = [
            "t": Self.ms(h.timestamp), "rx": Self.ms(Date()),
            "mag": h.magneticHeading, "true": h.trueHeading, "acc": h.headingAccuracy,
            "x": h.x, "y": h.y, "z": h.z,
        ]
        rec["flat"] = flat.map { $0 as Any } ?? NSNull()
        rec["tilt"] = tiltDeg.map { $0 as Any } ?? NSNull()
        queue.async { [self] in
            if let d = Self.line(rec) { headingBuf.append(d); headings += 1 }
        }
    }

    /// Called on the motion OperationQueue at 50 Hz.
    func motion(_ dm: CMDeviceMotion) {
        guard motionEnabled else { return }
        let ua = dm.userAcceleration, g = dm.gravity, rr = dm.rotationRate
        let q = dm.attitude.quaternion, mf = dm.magneticField
        // CMDeviceMotion.timestamp is seconds since boot; convert to epoch ms.
        let t = (Date().timeIntervalSince1970 - (ProcessInfo.processInfo.systemUptime - dm.timestamp)) * 1000
        let row = String(
            format: "%.0f,%.5f,%.5f,%.5f,%.5f,%.5f,%.5f,%.5f,%.5f,%.5f,%.6f,%.6f,%.6f,%.6f,%.3f,%.3f,%.3f,%d\n",
            t, ua.x, ua.y, ua.z, g.x, g.y, g.z, rr.x, rr.y, rr.z,
            q.w, q.x, q.y, q.z, mf.field.x, mf.field.y, mf.field.z, Int(mf.accuracy.rawValue))
        queue.async { [self] in
            motionBuf.append(Data(row.utf8))
            motionRows += 1
        }
    }

    /// Must run on `queue`.
    private func flushLocked() {
        guard !closed else { return }
        func drain(_ buf: inout Data, _ h: FileHandle?) {
            guard let h, !buf.isEmpty else { return }
            do {
                try h.write(contentsOf: buf)
                bytes += buf.count
                buf.removeAll(keepingCapacity: true)
            } catch {
                NSLog("[TestLog] write failed: \(error.localizedDescription)")
            }
        }
        drain(&gpsBuf, gpsHandle)
        drain(&headingBuf, headingHandle)
        drain(&motionBuf, motionHandle)
        pendingGps = 0
    }

    private func counters() -> [String: Any] {
        return ["fixes": fixes, "headings": headings, "motionRows": motionRows,
                "bytes": bytes, "longestGapMs": longestGapMs, "lastSeq": seq]
    }

    func status() -> [String: Any] { queue.sync { counters() } }

    /// Flush, close the files and return the final counters.
    func close() -> [String: Any] {
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers.removeAll()
        return queue.sync {
            timer?.cancel()
            timer = nil
            flushLocked()
            closed = true
            try? gpsHandle.synchronize(); try? gpsHandle.close()
            try? headingHandle.synchronize(); try? headingHandle.close()
            try? motionHandle?.synchronize(); try? motionHandle?.close()
            return counters()
        }
    }
}


// MARK: - AirPods head tracking

/// CMHeadphoneMotionManager yaw stream (AirPods Pro/Max/3rd-gen and
/// some Beats). The yaw reference is ARBITRARY (wherever the head
/// pointed at connect), so JS learns the offset against trusted compass/
/// course headings (lib/headTracking.ts, Soundscape's calibration idea)
/// and only then uses it as the facing source. Events are throttled to
/// >= 2 deg deltas (or 500 ms heartbeats) to match the compass filter.
@objc(HeadTrackingPlugin)
public class HeadTrackingPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "HeadTrackingPlugin"
    public let jsName = "HeadTracking"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start",     returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop",      returnType: CAPPluginReturnPromise),
    ]

    private let motion = CMHeadphoneMotionManager()
    private var lastSentDeg: Double?
    private var lastSentAtMs: Double = 0

    @objc func available(_ call: CAPPluginCall) {
        call.resolve([
            "available": motion.isDeviceMotionAvailable
                && CMHeadphoneMotionManager.authorizationStatus() != .denied,
        ])
    }

    @objc func start(_ call: CAPPluginCall) {
        guard motion.isDeviceMotionAvailable else {
            call.reject("Headphone motion not available")
            return
        }
        guard !motion.isDeviceMotionActive else {
            call.resolve()
            return
        }
        motion.startDeviceMotionUpdates(to: OperationQueue()) { [weak self] dm, _ in
            guard let self, let dm else { return }
            // attitude.yaw is radians, counter-clockwise positive about
            // the vertical axis; compass headings are clockwise degrees.
            var deg = (-dm.attitude.yaw * 180 / .pi)
                .truncatingRemainder(dividingBy: 360)
            if deg < 0 { deg += 360 }
            let now = Date().timeIntervalSince1970 * 1000
            let moved = self.lastSentDeg.map {
                abs((deg - $0 + 540).truncatingRemainder(dividingBy: 360) - 180) >= 2
            } ?? true
            guard moved || now - self.lastSentAtMs >= 500 else { return }
            self.lastSentDeg = deg
            self.lastSentAtMs = now
            self.notifyListeners("headYaw", data: ["yawDeg": deg, "timestamp": now])
        }
        call.resolve()
    }

    @objc func stop(_ call: CAPPluginCall) {
        motion.stopDeviceMotionUpdates()
        lastSentDeg = nil
        call.resolve()
    }
}

// MARK: - Native speech

@objc(NativeSpeechPlugin)
public class NativeSpeechPlugin: CAPPlugin, CAPBridgedPlugin, AVSpeechSynthesizerDelegate {
    public let identifier = "NativeSpeechPlugin"
    public let jsName = "NativeSpeech"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available",  returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "speak",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel",     returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isSpeaking", returnType: CAPPluginReturnPromise),
    ]

    private let synthesizer = AVSpeechSynthesizer()
    /// Serializes session acquire/release against delegate callbacks.
    private let speechQueue = DispatchQueue(label: "org.pharos.nativespeech")
    private var holdingSession = false

    override public func load() {
        synthesizer.delegate = self
    }

    @objc func available(_ call: CAPPluginCall) {
        call.resolve(["available": true])
    }

    @objc func speak(_ call: CAPPluginCall) {
        guard let text = call.getString("text"), !text.isEmpty else {
            call.reject("Missing text")
            return
        }
        let interrupt = call.getBool("interrupt") ?? false
        speechQueue.async { [self] in
            if !holdingSession {
                NavAudioSession.acquire("speech")
                holdingSession = true
            }
            if interrupt, synthesizer.isSpeaking {
                synthesizer.stopSpeaking(at: .immediate)
            }
            let u = AVSpeechUtterance(string: text)
            // Mirror the web path's SpeechSynthesisUtterance rate 1.05.
            u.rate = min(AVSpeechUtteranceDefaultSpeechRate * 1.05,
                         AVSpeechUtteranceMaximumSpeechRate)
            u.pitchMultiplier = 1.0
            u.volume = 1.0
            synthesizer.speak(u)
            call.resolve()
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        speechQueue.async { [self] in
            synthesizer.stopSpeaking(at: .immediate)
            call.resolve()
        }
    }

    @objc func isSpeaking(_ call: CAPPluginCall) {
        speechQueue.async { [self] in
            call.resolve(["speaking": synthesizer.isSpeaking])
        }
    }

    /// Release this plugin's hold on the shared session once the utterance
    /// queue drains (NavAudioSession in BeaconAudio.swift only deactivates
    /// — un-ducking other audio — when NO subsystem holds it, so speech
    /// finishing never cuts off running beacon audio).
    private func releaseSessionIfIdle() {
        speechQueue.async { [self] in
            guard holdingSession, !synthesizer.isSpeaking else { return }
            NavAudioSession.release("speech")
            holdingSession = false
        }
    }

    // Delegate -> JS "speechState" events keep a11y.ts's synchronous
    // "is speech in flight?" mirror accurate (guidance uses it to avoid
    // stomping its own sentences).

    public func speechSynthesizer(_ s: AVSpeechSynthesizer,
                                  didStart utterance: AVSpeechUtterance) {
        notifyListeners("speechState", data: ["speaking": true])
    }

    public func speechSynthesizer(_ s: AVSpeechSynthesizer,
                                  didFinish utterance: AVSpeechUtterance) {
        if !s.isSpeaking {
            notifyListeners("speechState", data: ["speaking": false])
        }
        releaseSessionIfIdle()
    }

    public func speechSynthesizer(_ s: AVSpeechSynthesizer,
                                  didCancel utterance: AVSpeechUtterance) {
        if !s.isSpeaking {
            notifyListeners("speechState", data: ["speaking": false])
        }
        releaseSessionIfIdle()
    }
}


/// Builds a session's share zip (plan.md T1.10).
///
/// Why: one walk's data is spread over PharosTestLogs: the session folder
/// (<sid>/gps.jsonl, analysis.jsonl, ...), the plan files it references
/// (_plans/) and the network day files (_net/). The zip carries all of it
/// so a shared walk is complete on its own. Layout once unzipped:
///   <sid>/gps.jsonl, <sid>/analysis.jsonl, ...   (the session's files)
///   <sid>/_plans/<planId>.json, <sid>/_net/<day>[.native].jsonl
/// It is staged in tmp/PharosShare/<sid>/ and zipped with NSFileCoordinator's
/// `.forUploading` (built in; no zip library). The zip is left at
/// tmp/PharosShare/<sid>.zip until the next export of that session.
enum SessionExporter {
    struct Output {
        let zip: URL
        let bytes: Int64
        let files: [String]
    }

    enum ExportError: LocalizedError {
        case noSession(String)
        case zipFailed(String)
        var errorDescription: String? {
            switch self {
            case .noSession(let d): return "no session folder \(d)"
            case .zipFailed(let m): return "zip failed: \(m)"
            }
        }
    }

    static func zip(dir: String, extras: [String]) throws -> Output {
        let fm = FileManager.default
        guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else {
            throw ExportError.noSession(dir)
        }
        let root = docs.appendingPathComponent("PharosTestLogs", isDirectory: true)
        let session = root.appendingPathComponent(dir, isDirectory: true)
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: session.path, isDirectory: &isDir), isDir.boolValue else {
            throw ExportError.noSession(dir)
        }
        let shareRoot = fm.temporaryDirectory.appendingPathComponent("PharosShare", isDirectory: true)
        let stage = shareRoot.appendingPathComponent(dir, isDirectory: true)
        let zipURL = shareRoot.appendingPathComponent("\(dir).zip")
        try? fm.removeItem(at: stage)
        try? fm.removeItem(at: zipURL)
        try fm.createDirectory(at: stage, withIntermediateDirectories: true)

        var files: [String] = []
        for name in try fm.contentsOfDirectory(atPath: session.path) where !name.hasPrefix(".") {
            try fm.copyItem(at: session.appendingPathComponent(name), to: stage.appendingPathComponent(name))
            files.append(name)
        }
        for rel in extras {
            let src = root.appendingPathComponent(rel)
            guard fm.fileExists(atPath: src.path) else { continue }
            let dst = stage.appendingPathComponent(rel)
            try fm.createDirectory(at: dst.deletingLastPathComponent(), withIntermediateDirectories: true)
            try fm.copyItem(at: src, to: dst)
            files.append(rel)
        }

        var coordError: NSError?
        var copyError: Error?
        NSFileCoordinator().coordinate(readingItemAt: stage, options: .forUploading, error: &coordError) { tmpZip in
            // The coordinator's zip only lives inside this block.
            do { try fm.copyItem(at: tmpZip, to: zipURL) } catch { copyError = error }
        }
        if let e = coordError ?? copyError { throw ExportError.zipFailed(e.localizedDescription) }
        try? fm.removeItem(at: stage)
        let bytes = (try? fm.attributesOfItem(atPath: zipURL.path)[.size] as? NSNumber)?.int64Value ?? -1
        return Output(zip: zipURL, bytes: bytes, files: files.sorted())
    }
}
