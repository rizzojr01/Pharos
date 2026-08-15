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
//     this plugin over Capacitor Geolocation when available).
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
        Self.setKeepAlive(true)
        NSLog("[BgLoc] background location watch started")
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            manager?.stopUpdatingLocation()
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
    /// Serializes session activate/deactivate against delegate callbacks.
    private let speechQueue = DispatchQueue(label: "org.pharos.nativespeech")
    private var sessionActive = false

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
            activateSessionIfNeeded()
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

    /// .playback + `audio` UIBackgroundMode is what lets callouts speak
    /// with the screen off. .duckOthers lowers the user's music/podcast
    /// under each callout instead of silencing it; .spokenAudio tells the
    /// system this is speech-shaped audio.
    private func activateSessionIfNeeded() {
        guard !sessionActive else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .spokenAudio,
                                    options: [.duckOthers])
            try session.setActive(true)
            sessionActive = true
        } catch {
            NSLog("[Speech] audio session activation failed: \(error)")
        }
    }

    /// Release the session (un-ducking other audio) once the queue drains.
    private func deactivateSessionIfIdle() {
        speechQueue.async { [self] in
            guard sessionActive, !synthesizer.isSpeaking else { return }
            do {
                try AVAudioSession.sharedInstance()
                    .setActive(false, options: [.notifyOthersOnDeactivation])
                sessionActive = false
            } catch {
                // Another subsystem (mic capture, beacon audio) may hold
                // the session; leaving it active is harmless.
            }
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
        deactivateSessionIfIdle()
    }

    public func speechSynthesizer(_ s: AVSpeechSynthesizer,
                                  didCancel utterance: AVSpeechUtterance) {
        if !s.isSpeaking {
            notifyListeners("speechState", data: ["speaking": false])
        }
        deactivateSessionIfIdle()
    }
}
