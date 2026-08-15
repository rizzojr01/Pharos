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
    ]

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
        Self.setKeepAlive(true)
        NSLog("[BgLoc] background location watch started")
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            manager?.stopUpdatingLocation()
            manager?.stopUpdatingHeading()
            manager?.allowsBackgroundLocationUpdates = false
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
        guard let loc = locations.last else { return }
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
        // Prefer true north (needs location, which this manager has);
        // CoreLocation encodes "invalid" as negative values.
        let h = newHeading.trueHeading >= 0
            ? newHeading.trueHeading : newHeading.magneticHeading
        guard h >= 0 else { return }
        notifyListeners("heading", data: [
            "headingDeg": h,
            "accuracy": newHeading.headingAccuracy,
            "timestamp": newHeading.timestamp.timeIntervalSince1970 * 1000,
        ])
    }

    public func locationManager(_ manager: CLLocationManager,
                                didFailWithError error: Error) {
        notifyListeners("locationError",
                        data: ["message": error.localizedDescription])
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
