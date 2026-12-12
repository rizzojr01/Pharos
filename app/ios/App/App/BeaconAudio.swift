//
//  BeaconAudio.swift
//
//  Native port of the web spatial-audio guidance engine (lib/audio.ts).
//
//  Why native: the beacon tones lived in the WKWebView's AudioContext,
//  and iOS interrupts the WebContent audio session the moment the screen
//  locks ("AudioSession::beginInterruption") — beeping stopped on every
//  pocketed trip even though the process stayed alive. AVAudioEngine on
//  the app's own .playback session (+ `audio` UIBackgroundMode) keeps
//  playing with the screen off. The web engine remains the fallback for
//  web/Android; audio.ts probes this plugin and forwards to it when
//  present.
//
//  Graph (mirrors the web node chain):
//
//    [loop buffer] -> beaconPlayer -> EnvironmentNode -> Varispeed -> MainMixer
//                        ^  ^             ^                 ^            ^
//                     volume position  pan algorithm     pitch =      master
//                    (dist*acc gain)  (equalPower|HRTF)  alignment     gain
//    [one-shot bufs] -> oneshotPlayer ------------------------------>  ^
//
//  Differences from the web engine, both deliberate:
//    - Rhythmic-mode pulses are BAKED into the loop buffer instead of
//      gain-gated by a JS timer: zero background timers, sample-accurate
//      envelopes, and the pulse rate is quantized to n pulses per 2 s
//      loop (n = 1..8, i.e. 0.5..4 Hz in 0.5 Hz steps).
//    - Alignment pitch is applied post-pan by a Varispeed unit (the web
//      engine varies the source's playbackRate; audibly identical for a
//      single source).
//

import AVFoundation
import Capacitor
import Foundation

// MARK: - Shared audio session (speech + beacons)

/// Holder-counted wrapper around the shared AVAudioSession. Speech holds
/// it per-utterance; the beacon engine holds it for the whole trip. The
/// session deactivates (un-ducking other audio) only when the last holder
/// releases — uncoordinated setActive(false) calls from one subsystem
/// were killing the other's audio.
enum NavAudioSession {
    private static let lock = NSLock()
    private static var holders = Set<String>()

    static func acquire(_ holder: String) {
        lock.lock()
        let wasEmpty = holders.isEmpty
        holders.insert(holder)
        lock.unlock()
        guard wasEmpty else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            // .playback + `audio` background mode = keeps playing with the
            // screen off. .duckOthers lowers the user's music/podcast under
            // guidance audio rather than silencing it.
            try session.setCategory(.playback, mode: .default,
                                    options: [.duckOthers])
            try session.setActive(true)
        } catch {
            NSLog("[NavAudio] session activation failed: \(error)")
        }
    }

    static func release(_ holder: String) {
        lock.lock()
        holders.remove(holder)
        let isEmpty = holders.isEmpty
        lock.unlock()
        guard isEmpty else { return }
        // Only deactivate a session WE still own. The speech recognizer
        // (route dictation mic) reconfigures the shared session to
        // .playAndRecord underneath us; a trailing release here — e.g. the
        // "Listening..." utterance's didCancel landing after the mic tap
        // went live — would setActive(false) under the recognizer and kill
        // capture after a brief window. If the category is no longer the
        // .playback we configured, someone else owns the session: leave it.
        let session = AVAudioSession.sharedInstance()
        guard session.category != .playAndRecord else { return }
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // The mic or another subsystem may still hold the OS session;
            // leaving it active is harmless.
        }
    }

    /// Explicit hand-back after the speech recognizer (route dictation)
    /// is done with the mic. The recognizer plugin leaves the shared
    /// session in .playAndRecord + defaultToSpeaker — phone-speaker
    /// routing, no Bluetooth A2DP — and never restores it. Neither
    /// acquire (configures only when the holder set was empty) nor
    /// release (deliberately refuses to touch a mic-owned session) will
    /// repair that, so without this call, beacon audio and callouts stay
    /// stranded on the phone speaker for the rest of the session even
    /// with glasses connected. Called from JS on every dictation exit
    /// path. One retry: the recognizer's engine teardown is async and a
    /// category change can race it.
    static func restoreAfterMic() {
        restoreAfterMicAttempt(retry: true)
    }

    private static func restoreAfterMicAttempt(retry: Bool) {
        lock.lock()
        let held = !holders.isEmpty
        lock.unlock()
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default,
                                    options: [.duckOthers])
            if held {
                try session.setActive(true)
            } else {
                // Nothing is playing: leave the category corrected for
                // the next acquire, but give the hardware back.
                try session.setActive(false, options: [.notifyOthersOnDeactivation])
            }
        } catch {
            NSLog("[NavAudio] restore after mic failed: \(error)")
            if retry {
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) {
                    restoreAfterMicAttempt(retry: false)
                }
            }
        }
    }

    /// Re-assert category + active after an interruption ended (a phone
    /// call deactivates the session underneath the holders).
    static func reassert() {
        lock.lock()
        let held = !holders.isEmpty
        lock.unlock()
        guard held else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default,
                                    options: [.duckOthers])
            try session.setActive(true)
        } catch {
            NSLog("[NavAudio] session reassert failed: \(error)")
        }
    }
}

// MARK: - Buffer synthesis (ports of the audio.ts make*Buffer functions)

private let kSampleRate: Double = 44_100
private let kLoopDur: Double = 2.0

private func makeMonoBuffer(_ n: Int, _ fill: (Int, Double) -> Float) -> AVAudioPCMBuffer? {
    guard let fmt = AVAudioFormat(standardFormatWithSampleRate: kSampleRate,
                                  channels: 1),
          let buf = AVAudioPCMBuffer(pcmFormat: fmt,
                                     frameCapacity: AVAudioFrameCount(n))
    else { return nil }
    buf.frameLength = AVAudioFrameCount(n)
    guard let data = buf.floatChannelData?[0] else { return nil }
    for i in 0..<n { data[i] = fill(i, Double(i) / kSampleRate) }
    return buf
}

/// "tone": two detuned partials (440+442 Hz) + slow 3 Hz tremolo.
private func toneSample(_ t: Double) -> Float {
    let tremolo = 0.7 + 0.3 * sin(2 * .pi * 3 * t)
    let s = 0.5 * sin(2 * .pi * 440 * t) + 0.5 * sin(2 * .pi * 442 * t)
    return Float(0.4 * tremolo * s)
}

/// "sonar": a ping every 500 ms, each a 200 ms downward 1400->700 Hz sweep.
private func sonarSample(_ t: Double) -> Float {
    let tIn = t.truncatingRemainder(dividingBy: 0.5)
    guard tIn < 0.20 else { return 0 }
    let f0 = 1400.0, f1 = 700.0, pingDur = 0.20
    let phase = 2 * Double.pi * (f0 * tIn + (f1 - f0) * tIn * tIn / (2 * pingDur))
    let attack = 0.008
    let env = tIn < attack ? tIn / attack : exp(-(tIn - attack) / 0.07)
    return Float(0.5 * env * sin(phase))
}

/// "tick": a 15 ms broadband-noise click every 200 ms.
private func tickSample(_ t: Double) -> Float {
    let tIn = t.truncatingRemainder(dividingBy: 0.20)
    guard tIn < 0.015 else { return 0 }
    let attack = 0.0015
    let env = tIn < attack ? tIn / attack : exp(-(tIn - attack) / 0.004)
    return Float(0.55 * env * (Double.random(in: -1...1)))
}

/// The looping beacon buffer. `pulsesPerLoop` > 0 bakes the rhythmic-mode
/// gate envelope (15 ms attack, hold, 50 ms decay — the web engine's
/// exact pulse shape) into the samples; 0 = continuous.
private func makeBeaconLoop(sound: String, pulsesPerLoop: Int) -> AVAudioPCMBuffer? {
    let n = Int(kLoopDur * kSampleRate)
    let base: (Double) -> Float
    switch sound {
    case "sonar": base = sonarSample
    case "tick":  base = tickSample
    default:      base = toneSample
    }
    if pulsesPerLoop <= 0 {
        return makeMonoBuffer(n) { _, t in base(t) }
    }
    let period = kLoopDur / Double(pulsesPerLoop)
    let pulse = min(0.15, period * 0.4)   // on-time, from the web engine
    let attack = 0.015
    let decay = 0.05
    return makeMonoBuffer(n) { _, t in
        let tIn = t.truncatingRemainder(dividingBy: period)
        let env: Double
        if tIn < attack {
            env = tIn / attack
        } else if tIn < pulse {
            env = 1
        } else if tIn < pulse + decay {
            // exponentialRamp to 0.0001 over `decay`, like the web gate.
            env = pow(0.0001, (tIn - pulse) / decay)
        } else {
            env = 0
        }
        return base(t) * Float(env)
    }
}

/// Obstacle buzz: low 130 Hz fundamental + two harmonics with 28 Hz
/// amplitude modulation ("roughness" band — harsh and attention-grabbing
/// at any volume). Spectrally below every beacon sound so the channels
/// never mask each other. All frequencies divide the 2 s loop cleanly.
private func buzzSample(_ t: Double) -> Float {
    let rough = 0.55 + 0.45 * sin(2 * .pi * 28 * t)
    let s = 0.5 * sin(2 * .pi * 130 * t)
        + 0.3 * sin(2 * .pi * 260 * t)
        + 0.2 * sin(2 * .pi * 390 * t)
    return Float(0.5 * rough * s)
}

private func makeObstacleLoop() -> AVAudioPCMBuffer? {
    let n = Int(kLoopDur * kSampleRate)
    return makeMonoBuffer(n) { _, t in buzzSample(t) }
}

/// One-shot chimes: summed sines, fast attack, exponential decay.
private func makePing(freqs: [Double], decaySec: Double) -> AVAudioPCMBuffer? {
    let n = Int(decaySec * kSampleRate)
    return makeMonoBuffer(n) { _, t in
        let env = (1 - exp(-t / 0.005)) * exp(-t / (decaySec / 4))
        var s = 0.0
        for f in freqs { s += sin(2 * .pi * f * t) }
        return Float((0.5 / Double(freqs.count)) * env * s)
    }
}

// MARK: - Soundscape band-sound assets
//
// Band sounds (audio.ts BandBeaconSound) encode alignment as discrete
// pre-authored TRACKS — "aplus" (dead-on, melody + confirmation ding),
// "a" (on-axis), "b" (wide off-axis), "behind" — instead of a pitch bend.
// The WAVs ship inside the webview assets (public/sounds/beacons/, synced
// by `cap sync`), so the bundle needs no Xcode project changes. All
// tracks in a set are equal-length phase-locked loops; JS resolves the
// active band per pose (setPose `band`) and this engine crossfades
// per-band players toward it.

private let kBandNames = ["aplus", "a", "b", "behind"]
private let kBandSets: [String: [String]] = [
    "classic": ["aplus", "a"],
    "mallet":  ["aplus", "a", "behind"],
    "new":     ["aplus", "a", "b", "behind"],
    "ping":    ["aplus", "a", "b"],
    "signal":  ["aplus", "a"],
]

/// Load a WAV from the bundled webview assets into a PCM buffer (the
/// files are 44.1 kHz mono Int16; processingFormat converts to the
/// engine-standard Float32). Nil (synth fallback) on any failure.
private func loadBeaconWav(_ relPath: String) -> AVAudioPCMBuffer? {
    guard let base = Bundle.main.resourceURL else { return nil }
    let url = base.appendingPathComponent("public/sounds/beacons/\(relPath)")
    guard FileManager.default.fileExists(atPath: url.path) else {
        NSLog("[NavAudio] beacon asset missing: \(relPath)")
        return nil
    }
    do {
        let file = try AVAudioFile(forReading: url)
        guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat,
                                         frameCapacity: AVAudioFrameCount(file.length))
        else { return nil }
        try file.read(into: buf)
        return buf
    } catch {
        NSLog("[NavAudio] beacon asset load failed \(relPath): \(error)")
        return nil
    }
}

// MARK: - Engine

final class BeaconEngine {
    private let engine = AVAudioEngine()
    private let beaconPlayer = AVAudioPlayerNode()
    private let oneshotPlayer = AVAudioPlayerNode()
    private let envNode = AVAudioEnvironmentNode()
    private let varispeed = AVAudioUnitVarispeed()
    // Obstacle channel: its own environment node so the beacon's
    // alignment-pitch varispeed never touches it (the beacon's env output
    // runs through that varispeed; sharing it would couple the buzz's
    // pitch to how well the user faces the BEACON). Its own varispeed
    // carries the proximity-urgency pitch instead. Listener orientation
    // is mirrored from the beacon env on every pose update.
    private let obstaclePlayer = AVAudioPlayerNode()
    private let obstacleEnv = AVAudioEnvironmentNode()
    private let obstacleVarispeed = AVAudioUnitVarispeed()
    private var obstacleActive = false
    // Volume/rate ramp toward the latest scan's targets. Scans land every
    // ~2 s and AVAudioPlayerNode.volume has no built-in smoothing, so raw
    // assignment produces audible loudness STEPS. A 50 ms one-pole ramp
    // (tau ~0.8 s, matching the web engine's setTargetAtTime constant)
    // fuses them into a continuous crescendo/decrescendo. Runs on the
    // plugin's serial queue — same isolation as every other engine touch.
    private let queue: DispatchQueue
    private var obstacleRampTimer: DispatchSourceTimer?
    private var obstacleTargetVolume: Float = 0
    private var obstacleTargetRate: Float = 1
    private var obstacleStopping = false

    /// All state guarded by the plugin's serial queue (see BeaconAudioPlugin).
    private var sound = "tone"
    private var mode = "continuous"      // "continuous" | "rhythmic"
    private var pulsesPerLoop = 3        // 1.5 Hz default (n per 2 s loop)
    private var distGain: Float = 1
    private var accGain: Float = 1
    private var running = false

    private var loopBuf: AVAudioPCMBuffer?
    private let obstacleBuf = makeObstacleLoop()
    private let arrivalBuf = makePing(freqs: [659.25, 830.61], decaySec: 0.25)
    private let finalBuf = makePing(freqs: [523.25, 659.25, 783.99], decaySec: 0.6)
    private let crossingBuf = makePing(freqs: [440.0, 466.16], decaySec: 0.5)
    // Soundscape route one-shots (nil when assets absent; synth fallback).
    private let routeStartBuf = loadBeaconWav("route/start.wav")
    private let routeEndBuf = loadBeaconWav("route/end.wav")

    // Band-sound playback: one player per band name, all connected to the
    // beacon env node; the active band's volume ramps up, the rest down.
    private var bandPlayers: [String: AVAudioPlayerNode] = [:]
    private var bandBufs: [String: AVAudioPCMBuffer] = [:]
    private var currentBand = "a"
    private var bandRampTimer: DispatchSourceTimer?
    /// True when the selected sound is band-based AND its assets loaded;
    /// otherwise the synth loop path runs (band names synthesize the
    /// familiar tone as a fallback, so guidance never goes silent).
    private var usingBands: Bool { kBandSets[sound] != nil && !bandBufs.isEmpty }

    init(queue: DispatchQueue) {
        self.queue = queue
        engine.attach(beaconPlayer)
        engine.attach(oneshotPlayer)
        engine.attach(envNode)
        engine.attach(varispeed)
        engine.attach(obstaclePlayer)
        engine.attach(obstacleEnv)
        engine.attach(obstacleVarispeed)

        let mono = AVAudioFormat(standardFormatWithSampleRate: kSampleRate, channels: 1)
        let stereo = AVAudioFormat(standardFormatWithSampleRate: kSampleRate, channels: 2)
        engine.connect(beaconPlayer, to: envNode, format: mono)
        engine.connect(envNode, to: varispeed, format: stereo)
        engine.connect(varispeed, to: engine.mainMixerNode, format: stereo)
        engine.connect(oneshotPlayer, to: engine.mainMixerNode, format: mono)
        engine.connect(obstaclePlayer, to: obstacleEnv, format: mono)
        engine.connect(obstacleEnv, to: obstacleVarispeed, format: stereo)
        engine.connect(obstacleVarispeed, to: engine.mainMixerNode, format: stereo)

        // Band players share the beacon's env node (and thus its listener
        // orientation, pan algorithm choice, and the varispeed stage —
        // which stays at rate 1 for band sounds).
        for b in kBandNames {
            let p = AVAudioPlayerNode()
            engine.attach(p)
            engine.connect(p, to: envNode, format: mono)
            bandPlayers[b] = p
        }

        // Distance attenuation is driven by our own distGain stage (as on
        // web, where the panner has rolloffFactor 0): a huge reference
        // distance keeps the environment node's own rolloff at unity.
        envNode.distanceAttenuationParameters.referenceDistance = 10_000
        envNode.listenerPosition = AVAudio3DPoint(x: 0, y: 0, z: 0)
        envNode.outputVolume = 1
        beaconPlayer.renderingAlgorithm = .equalPowerPanning   // "stereo" default
        beaconPlayer.position = AVAudio3DPoint(x: 0, y: 0, z: -1)
        for (_, p) in bandPlayers {
            p.renderingAlgorithm = .equalPowerPanning
            p.position = AVAudio3DPoint(x: 0, y: 0, z: -1)
        }
        // Obstacle env mirrors the beacon env's settings; volume rides the
        // player (proximity gain computed in JS, like distGain does).
        obstacleEnv.distanceAttenuationParameters.referenceDistance = 10_000
        obstacleEnv.listenerPosition = AVAudio3DPoint(x: 0, y: 0, z: 0)
        obstacleEnv.outputVolume = 1
        obstaclePlayer.renderingAlgorithm = .equalPowerPanning
        obstaclePlayer.position = AVAudio3DPoint(x: 0, y: 0, z: -1)

        // Interruptions (phone call, Siri): AVAudioEngine stops and does
        // not restart itself. Resume when the interruption ends.
        // Both observers hop onto the plugin's serial queue: notifications
        // are posted on arbitrary threads, and restarting the engine there
        // raced setPose/setBeaconSound mutating the same players (Bluetooth
        // headsets renegotiate the route often enough to make it matter).
        NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil,
            queue: nil) { [weak self] note in
                guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                      AVAudioSession.InterruptionType(rawValue: raw) == .ended
                else { return }
                queue.async { self?.restartAfterInterruption() }
            }
        // Route/config changes (headphones out, glasses connect) also stop
        // the engine on occasion; same recovery.
        NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine,
            queue: nil) { [weak self] _ in
                queue.async { self?.restartAfterInterruption() }
            }
    }

    func configure(mode: String, panMode: String, sound: String,
                   masterGain: Float, pulseHz: Double) {
        self.mode = mode
        self.sound = sound
        self.pulsesPerLoop = Self.quantizePulses(pulseHz)
        engine.mainMixerNode.outputVolume = masterGain
        setPanMode(panMode)
        loadBandSet()
        loopBuf = makeBeaconLoop(sound: sound,
                                 pulsesPerLoop: mode == "rhythmic" ? pulsesPerLoop : 0)
    }

    /// (Re)load the current sound's band WAVs; empty for synth sounds or
    /// when assets are missing (usingBands then routes to the synth path).
    private func loadBandSet() {
        bandBufs = [:]
        guard let bands = kBandSets[sound] else { return }
        for b in bands {
            if let buf = loadBeaconWav("\(sound)/\(b).wav") { bandBufs[b] = buf }
        }
    }

    private static func quantizePulses(_ hz: Double) -> Int {
        let clamped = max(0.5, min(4.0, hz.isFinite ? hz : 1.5))
        return max(1, Int((clamped * kLoopDur).rounded()))
    }

    func start() throws {
        NavAudioSession.acquire("beacon")
        if !engine.isRunning {
            engine.prepare()
            try engine.start()
        }
        oneshotPlayer.play()
        scheduleLoop()
        running = true
    }

    func stop() {
        running = false
        obstacleActive = false
        obstacleStopping = false
        stopObstacleRamp()
        stopBandRamp()
        beaconPlayer.stop()
        for (_, p) in bandPlayers { p.stop() }
        oneshotPlayer.stop()
        obstaclePlayer.stop()
        engine.stop()
        NavAudioSession.release("beacon")
    }

    private func scheduleLoop() {
        if usingBands {
            beaconPlayer.stop()
            // All band loops are equal length; starting them back-to-back
            // keeps them phase-locked to well under a beat, so the volume
            // crossfade between bands never skips the melody.
            for b in kBandNames {
                guard let p = bandPlayers[b] else { continue }
                p.stop()
                guard let buf = bandBufs[b] else { continue }
                p.volume = 0
                p.scheduleBuffer(buf, at: nil, options: .loops)
                p.play()
            }
            applyVolume()
            return
        }
        for (_, p) in bandPlayers { p.stop() }
        guard let loopBuf else { return }
        beaconPlayer.stop()
        beaconPlayer.scheduleBuffer(loopBuf, at: nil, options: .loops)
        beaconPlayer.play()
    }

    /// Regenerate + hot-swap the loop after a sound/mode/rate change. The
    /// brief gap is the same intentional "change took effect" feedback as
    /// on web.
    private func rebuildLoop() {
        loopBuf = makeBeaconLoop(sound: sound,
                                 pulsesPerLoop: mode == "rhythmic" ? pulsesPerLoop : 0)
        if running { scheduleLoop() }
    }

    private func restartAfterInterruption() {
        guard running else { return }
        NavAudioSession.reassert()
        if !engine.isRunning {
            engine.prepare()
            try? engine.start()
        }
        oneshotPlayer.play()
        scheduleLoop()
        if obstacleActive { scheduleObstacleLoop() }
    }

    // Pose / gains ---------------------------------------------------------

    func setPose(eastM: Float, northM: Float, headingDeg: Float,
                 pitchRate: Float, distGain: Float, band: String) {
        // Web coordinate mapping: x = east, z = -north; listener at the
        // origin facing `heading` (yaw is counter-clockwise positive, a
        // compass heading is clockwise, hence the sign flip).
        let pos = AVAudio3DPoint(x: eastM, y: 0, z: -northM)
        beaconPlayer.position = pos
        for (_, p) in bandPlayers { p.position = pos }
        if !band.isEmpty { currentBand = band }
        envNode.listenerAngularOrientation =
            AVAudio3DAngularOrientation(yaw: -headingDeg, pitch: 0, roll: 0)
        // The obstacle is world-anchored: its position only changes on
        // setObstacle, but its listener must rotate with every heading
        // update so the buzz stays pinned to the obstacle's real bearing.
        obstacleEnv.listenerAngularOrientation =
            AVAudio3DAngularOrientation(yaw: -headingDeg, pitch: 0, roll: 0)
        varispeed.rate = min(max(pitchRate, 0.25), 4.0)
        self.distGain = distGain
        applyVolume()
    }

    func setAccuracyGain(_ gain: Float) {
        accGain = gain
        applyVolume()
    }

    private func applyVolume() {
        let g = max(0, min(1, distGain * accGain))
        if usingBands {
            beaconPlayer.volume = 0
            ensureBandRamp()   // per-band players glide toward the active band
        } else {
            beaconPlayer.volume = g
        }
    }

    /// Fast one-pole crossfade of the band players toward
    /// (band == currentBand ? distGain*accGain : 0). ~80 ms time constant:
    /// band flips should feel immediate, and the loops are phase-locked so
    /// a quick fade can't skip the beat. Idles once settled.
    private func ensureBandRamp() {
        guard bandRampTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: 0.05)
        timer.setEventHandler { [weak self] in self?.bandRampTick() }
        timer.resume()
        bandRampTimer = timer
    }

    private func stopBandRamp() {
        bandRampTimer?.cancel()
        bandRampTimer = nil
    }

    private func bandRampTick() {
        let g = max(0, min(1, distGain * accGain))
        let alpha: Float = 0.465     // 1 - exp(-0.05 / 0.08)
        var settled = true
        for (b, p) in bandPlayers {
            guard bandBufs[b] != nil else { continue }
            let target: Float = b == currentBand ? g : 0
            let nv = p.volume + (target - p.volume) * alpha
            if abs(nv - target) < 0.002 {
                p.volume = target
            } else {
                p.volume = nv
                settled = false
            }
        }
        if settled { stopBandRamp() }
    }

    // Settings -------------------------------------------------------------

    func setMode(_ m: String) {
        guard m != mode else { return }
        mode = m
        // Band sounds carry their own rhythm; don't restart their loops
        // over a pulse-envelope change that doesn't apply to them.
        if !usingBands { rebuildLoop() }
    }

    func setPulseRate(_ hz: Double) {
        let n = Self.quantizePulses(hz)
        guard n != pulsesPerLoop else { return }
        pulsesPerLoop = n
        if mode == "rhythmic" && !usingBands { rebuildLoop() }
    }

    func setBeaconSound(_ s: String) {
        guard s != sound else { return }
        sound = s
        // Silence every loop BEFORE swapping assets: a stale synth loop or
        // the previous set's band players must not keep looping alongside
        // the new sound (field report: beacon "stuck" after tone -> classic).
        stopBandRamp()
        beaconPlayer.stop()
        for (_, p) in bandPlayers { p.stop() }
        loadBandSet()
        // The active band is chosen by JS from the previous sound's set; a
        // name this set lacks (e.g. "behind" from "new", switching to
        // "classic") would leave every band player at volume 0 until the
        // next pose with a valid band. Start on the on-axis track instead.
        if usingBands, bandBufs[currentBand] == nil { currentBand = "a" }
        rebuildLoop()
    }

    /// Engine internals for the on-screen debug readout (BeaconAudioPlugin
    /// `debugState`): what is playing, which band is active, where the
    /// beacon is positioned. Read on the plugin queue like everything else.
    func debugState() -> [String: Any] {
        let players = bandPlayers
            .sorted { $0.key < $1.key }
            .map { "\($0.key)\($0.value.isPlaying ? "*" : "")=\(String(format: "%.2f", $0.value.volume))" }
            .joined(separator: " ")
        let pos = beaconPlayer.position
        return [
            "sound": sound,
            "mode": mode,
            "running": running,
            "usingBands": usingBands,
            "currentBand": currentBand,
            "players": players,
            "position": String(format: "e%.0f n%.0f", pos.x, -pos.z),
            "yawDeg": -Double(envNode.listenerAngularOrientation.yaw),
        ]
    }

    func setPanMode(_ p: String) {
        let algo: AVAudio3DMixingRenderingAlgorithm =
            p == "hrtf" ? .HRTFHQ : .equalPowerPanning
        beaconPlayer.renderingAlgorithm = algo
        for (_, pl) in bandPlayers { pl.renderingAlgorithm = algo }
        obstaclePlayer.renderingAlgorithm = algo
    }

    // Obstacle channel --------------------------------------------------------

    /// Place/refresh the obstacle buzz at a world-frame offset from the
    /// listener (same east/north mapping as the beacon). `gain` and `rate`
    /// carry the proximity urgency, both computed in JS (single source of
    /// truth shared with the web engine); the ramp below glides toward
    /// them instead of stepping.
    func setObstacle(eastM: Float, northM: Float, gain: Float, rate: Float) {
        guard running else { return }
        obstaclePlayer.position = AVAudio3DPoint(x: eastM, y: 0, z: -northM)
        obstacleTargetVolume = max(0, min(1, gain))
        obstacleTargetRate = min(max(rate, 0.25), 4.0)
        obstacleStopping = false
        if !obstacleActive {
            obstacleActive = true
            obstaclePlayer.volume = 0            // ramp in from silence
            obstacleVarispeed.rate = obstacleTargetRate
            scheduleObstacleLoop()
        }
        ensureObstacleRamp()
    }

    /// Fade the buzz out (gentle decrescendo), then stop the player.
    func clearObstacle() {
        guard obstacleActive else { return }
        obstacleStopping = true
        obstacleTargetVolume = 0
        ensureObstacleRamp()
    }

    private func scheduleObstacleLoop() {
        guard let obstacleBuf, engine.isRunning else { return }
        obstaclePlayer.stop()
        obstaclePlayer.scheduleBuffer(obstacleBuf, at: nil, options: .loops)
        obstaclePlayer.play()
    }

    private func ensureObstacleRamp() {
        guard obstacleRampTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 0.05, repeating: 0.05)
        timer.setEventHandler { [weak self] in self?.obstacleRampTick() }
        timer.resume()
        obstacleRampTimer = timer
    }

    private func stopObstacleRamp() {
        obstacleRampTimer?.cancel()
        obstacleRampTimer = nil
    }

    private func obstacleRampTick() {
        // One-pole toward the targets: alpha = 1 - exp(-0.05 / 0.8).
        let alpha: Float = 0.0606
        let v = obstaclePlayer.volume
        let nv = v + (obstacleTargetVolume - v) * alpha
        obstaclePlayer.volume = nv
        let r = obstacleVarispeed.rate
        obstacleVarispeed.rate = r + (obstacleTargetRate - r) * alpha
        if obstacleStopping && nv < 0.005 {
            obstaclePlayer.stop()
            obstacleActive = false
            obstacleStopping = false
            stopObstacleRamp()
        } else if !obstacleStopping &&
                    abs(nv - obstacleTargetVolume) < 0.002 &&
                    abs(obstacleVarispeed.rate - obstacleTargetRate) < 0.002 {
            // Settled on the targets; idle the timer until the next scan.
            obstaclePlayer.volume = obstacleTargetVolume
            obstacleVarispeed.rate = obstacleTargetRate
            stopObstacleRamp()
        }
    }

    // One-shots ------------------------------------------------------------

    func playArrival()  { playOneShot(arrivalBuf) }
    // Soundscape Route End when bundled, else the synth chord.
    func playFinal()    { playOneShot(routeEndBuf ?? finalBuf) }
    func playCrossing() { playOneShot(crossingBuf) }
    // No synth fallback: silence, not a wrong chime, when the asset is absent.
    func playRouteStart() { playOneShot(routeStartBuf) }

    private func playOneShot(_ buf: AVAudioPCMBuffer?) {
        guard let buf, engine.isRunning else { return }
        oneshotPlayer.scheduleBuffer(buf)
        if !oneshotPlayer.isPlaying { oneshotPlayer.play() }
    }
}

// MARK: - Capacitor plugin

@objc(BeaconAudioPlugin)
public class BeaconAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BeaconAudioPlugin"
    public let jsName = "BeaconAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configure",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start",           returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop",            returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPose",         returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAccuracyGain", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMode",         returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPulseRate",    returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBeaconSound",  returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPanMode",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setObstacle",     returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearObstacle",   returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restoreSession",  returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "debugRoute",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "debugState",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playArrival",     returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playFinal",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playCrossing",    returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playRouteStart",  returnType: CAPPluginReturnPromise),
    ]

    /// Serializes every engine touch (Capacitor delivers calls concurrently).
    private let queue = DispatchQueue(label: "org.pharos.beaconaudio")
    private var engine: BeaconEngine?

    @objc func available(_ call: CAPPluginCall) {
        call.resolve(["available": true])
    }

    @objc func configure(_ call: CAPPluginCall) {
        let mode = call.getString("mode") ?? "continuous"
        let panMode = call.getString("panMode") ?? "stereo"
        let sound = call.getString("beaconSound") ?? "tone"
        let master = Float(call.getDouble("masterGain") ?? 0.85)
        let pulseHz = call.getDouble("pulseHz") ?? 1.5
        queue.async { [self] in
            let e = engine ?? BeaconEngine(queue: queue)
            engine = e
            e.configure(mode: mode, panMode: panMode, sound: sound,
                        masterGain: master, pulseHz: pulseHz)
            call.resolve()
        }
    }

    @objc func start(_ call: CAPPluginCall) {
        queue.async { [self] in
            guard let engine else {
                call.reject("configure() first")
                return
            }
            do {
                try engine.start()
                call.resolve()
            } catch {
                call.reject("Beacon audio failed to start: \(error.localizedDescription)")
            }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        queue.async { [self] in
            engine?.stop()
            call.resolve()
        }
    }

    @objc func setPose(_ call: CAPPluginCall) {
        let eastM = Float(call.getDouble("eastM") ?? 0)
        let northM = Float(call.getDouble("northM") ?? 0)
        let heading = Float(call.getDouble("headingDeg") ?? 0)
        let pitch = Float(call.getDouble("pitchRate") ?? 1)
        let dist = Float(call.getDouble("distGain") ?? 1)
        let band = call.getString("band") ?? ""
        queue.async { [self] in
            engine?.setPose(eastM: eastM, northM: northM, headingDeg: heading,
                            pitchRate: pitch, distGain: dist, band: band)
            call.resolve()
        }
    }

    @objc func setAccuracyGain(_ call: CAPPluginCall) {
        let gain = Float(call.getDouble("gain") ?? 1)
        queue.async { [self] in
            engine?.setAccuracyGain(gain)
            call.resolve()
        }
    }

    @objc func setMode(_ call: CAPPluginCall) {
        let mode = call.getString("mode") ?? "continuous"
        queue.async { [self] in
            engine?.setMode(mode)
            call.resolve()
        }
    }

    @objc func setPulseRate(_ call: CAPPluginCall) {
        let hz = call.getDouble("hz") ?? 1.5
        queue.async { [self] in
            engine?.setPulseRate(hz)
            call.resolve()
        }
    }

    @objc func setBeaconSound(_ call: CAPPluginCall) {
        let sound = call.getString("sound") ?? "tone"
        queue.async { [self] in
            engine?.setBeaconSound(sound)
            call.resolve()
        }
    }

    @objc func setPanMode(_ call: CAPPluginCall) {
        let panMode = call.getString("panMode") ?? "stereo"
        queue.async { [self] in
            engine?.setPanMode(panMode)
            call.resolve()
        }
    }

    @objc func setObstacle(_ call: CAPPluginCall) {
        let eastM = Float(call.getDouble("eastM") ?? 0)
        let northM = Float(call.getDouble("northM") ?? 0)
        let gain = Float(call.getDouble("gain") ?? 0)
        let rate = Float(call.getDouble("rate") ?? 1)
        queue.async { [self] in
            engine?.setObstacle(eastM: eastM, northM: northM, gain: gain, rate: rate)
            call.resolve()
        }
    }

    @objc func clearObstacle(_ call: CAPPluginCall) {
        queue.async { [self] in
            engine?.clearObstacle()
            call.resolve()
        }
    }

    /// Session-level repair; deliberately does not require a configured
    /// engine — dictation can run before any navigation has started.
    @objc func restoreSession(_ call: CAPPluginCall) {
        queue.async {
            NavAudioSession.restoreAfterMic()
            call.resolve()
        }
    }

    /// Ground-truth debug: the shared session's live category and the
    /// actual hardware route. Used to diagnose audio playing from the
    /// phone speaker while glasses are connected.
    @objc func debugRoute(_ call: CAPPluginCall) {
        let s = AVAudioSession.sharedInstance()
        let outs = s.currentRoute.outputs
            .map { "\($0.portType.rawValue)(\($0.portName))" }
            .joined(separator: "+")
        let ins = s.currentRoute.inputs
            .map { $0.portType.rawValue }
            .joined(separator: "+")
        NSLog("[NavAudio] debugRoute cat=\(s.category.rawValue) opts=\(s.categoryOptions.rawValue) out=\(outs) in=\(ins)")
        call.resolve([
            "category": s.category.rawValue,
            "options": Int(s.categoryOptions.rawValue),
            "outputs": outs,
            "inputs": ins,
        ])
    }

    @objc func debugState(_ call: CAPPluginCall) {
        queue.async { [self] in
            guard let engine else {
                call.resolve(["sound": "none", "mode": "none", "running": false,
                              "usingBands": false, "currentBand": "", "players": "",
                              "position": "", "yawDeg": 0])
                return
            }
            call.resolve(engine.debugState())
        }
    }

    @objc func playArrival(_ call: CAPPluginCall) {
        queue.async { [self] in engine?.playArrival(); call.resolve() }
    }

    @objc func playFinal(_ call: CAPPluginCall) {
        queue.async { [self] in engine?.playFinal(); call.resolve() }
    }

    @objc func playCrossing(_ call: CAPPluginCall) {
        queue.async { [self] in engine?.playCrossing(); call.resolve() }
    }

    @objc func playRouteStart(_ call: CAPPluginCall) {
        queue.async { [self] in engine?.playRouteStart(); call.resolve() }
    }
}
