//
//  SceneDescriber.swift
//
//  On-device scene description for blind pedestrians: SmolVLM2-500M via
//  MLX. Complements PathScout's curb/sidewalk segmentation with semantic
//  descriptions ordered LEFT TO RIGHT. The ~600 MB model is downloaded on
//  demand from the HuggingFace Hub (never bundled) into Application
//  Support, excluded from iCloud backup.
//
//  An actor gives single-flight for free: concurrent describe() calls
//  from the JS side serialize instead of racing the GPU.
//

import CoreImage
import Foundation
import HuggingFace
import MLX
import MLXHuggingFace
import MLXLMCommon
import MLXVLM
import Tokenizers

enum SceneDescribeError: LocalizedError {
    case notDownloaded
    case downloadStalled
    case lowMemory
    case tooHot

    var errorDescription: String? {
        switch self {
        case .notDownloaded: return "Scene describer model is not downloaded yet."
        case .downloadStalled:
            return "The download stalled. Check your connection and try again — it resumes where it left off."
        case .lowMemory: return "Not enough free memory to describe right now."
        case .tooHot: return "The phone is too warm. Try again in a minute."
        }
    }
}

/// Thread-safe download progress bookkeeping: throttles JS events to
/// meaningful deltas (the raw handler fires per network chunk), logs a
/// diagnostic line every few seconds, and tracks the last time the
/// fraction actually advanced so a stall can be detected and cancelled
/// instead of hanging the UI forever.
private final class DownloadWatch: @unchecked Sendable {
    private let lock = NSLock()
    private var lastFraction: Double = -1
    private var lastChangeAt = CFAbsoluteTimeGetCurrent()
    private var lastForwarded: Double = -1
    private var lastLogAt: CFAbsoluteTime = 0

    /// Record a callback; returns true when the value is worth forwarding.
    func tick(_ f: Double) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let now = CFAbsoluteTimeGetCurrent()
        if f > lastFraction {
            lastFraction = f
            lastChangeAt = now
        }
        if now - lastLogAt > 5 {
            lastLogAt = now
            NSLog("[SceneDescriber] download %.2f%%", f * 100)
        }
        if f >= 1 || f - lastForwarded >= 0.005 {
            lastForwarded = f
            return true
        }
        return false
    }

    var stalledSeconds: Double {
        lock.lock()
        defer { lock.unlock() }
        // Once the bytes are in, weight loading legitimately reports no
        // progress — never treat that phase as a stall.
        if lastFraction >= 0.999 { return 0 }
        return CFAbsoluteTimeGetCurrent() - lastChangeAt
    }
}

actor SceneDescriber {
    /// Pinned model snapshot (Apache 2.0): 8-bit language model with a
    /// full-precision vision encoder (vision quantizes badly). 620 MB on
    /// disk vs 1.02 GB for the bf16 repo, and correspondingly less
    /// inference RAM on 4-6 GB iPhones.
    static let modelID = "mlx-community/SmolVLM2-500M-Video-Instruct-mlx-8bit-skip-vision"

    /// Model-coupled prompt: left-to-right ordering is the product
    /// contract; the explicit bans (mood, color, scenery, guessing) fight
    /// the small model's tendency to add decorative "flair" that wastes a
    /// blind listener's time.
    static let prompt = """
        You are the eyes of a blind pedestrian. Report what is physically in \
        front of them in exactly three short parts, strictly ordered left to \
        right: left, then ahead, then right. Within each part, mention things \
        in this priority order: first hazards (road crossings, moving \
        vehicles, cyclists, curbs, steps, dropoffs, holes, poles, obstacles \
        blocking the path), then useful public features (benches and other \
        seating, water fountains, bus stops, building entrances and doors, \
        crosswalk buttons, storefronts), then people, then the ground surface \
        and where the clear path leads. Skip anything that fits none of \
        these. One plain sentence per part. Use an adjective only if it \
        changes how to walk (wet, broken, steep, blocked). Never comment on \
        mood, atmosphere, lighting, colors, or scenery. If something is \
        unclear, omit it rather than guess. No advice, no mention of the \
        photo, the camera, or yourself.
        """

    private static let minFreeMemoryBytes: UInt64 = 1_200 * 1024 * 1024

    private var container: ModelContainer?

    /// Application Support/SceneDescriber, excluded from iCloud backup —
    /// 600 MB of re-downloadable weights don't belong in backups.
    private static func downloadBase() throws -> URL {
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true
        ).appendingPathComponent("SceneDescriber", isDirectory: true)
        if !FileManager.default.fileExists(atPath: base.path) {
            try FileManager.default.createDirectory(
                at: base, withIntermediateDirectories: true)
            var noBackup = base
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? noBackup.setResourceValues(values)
        }
        return base
    }

    /// Flat directory the model files are downloaded into. We fetch the
    /// files ourselves with URLSession — swift-huggingface 0.9.0's
    /// large-file download path stalls at 0 bytes (reproduced on macOS
    /// against a healthy CDN) — and load via the factory's local-directory
    /// API, so the broken code path is never used.
    private static func modelDir() throws -> URL {
        try downloadBase().appendingPathComponent("model", isDirectory: true)
    }

    /// Written after every file has downloaded and size-verified.
    private static let completeMarker = ".complete"

    nonisolated static var isDownloaded: Bool {
        guard let dir = try? modelDir() else { return false }
        return FileManager.default.fileExists(
            atPath: dir.appendingPathComponent(completeMarker).path)
    }

    static func memoryOK() -> Bool {
        os_proc_available_memory() > Int(minFreeMemoryBytes)
    }

    /// Download missing snapshot files (HubApi resumes partial downloads)
    /// and load the model. Also the load-from-disk path when already
    /// downloaded — no network traffic in that case.
    func download(progress: @Sendable @escaping (Double) -> Void) async throws {
        if container != nil { return }
        let dir = try Self.modelDir()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let marker = dir.appendingPathComponent(Self.completeMarker)

        if !FileManager.default.fileExists(atPath: marker.path) {
            let watch = DownloadWatch()
            let work = Task {
                try await Self.fetchAllFiles(into: dir, watch: watch, progress: progress)
            }
            // Stall watchdog: 90 s with zero byte progress cancels so the UI
            // speaks a retry message instead of hanging. Completed files are
            // size-verified and skipped on the next attempt.
            let watchdog = Task {
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 15_000_000_000)
                    if watch.stalledSeconds > 90 {
                        NSLog("[SceneDescriber] download stalled; cancelling")
                        work.cancel()
                        break
                    }
                }
            }
            defer { watchdog.cancel() }
            do {
                try await work.value
            } catch {
                if work.isCancelled { throw SceneDescribeError.downloadStalled }
                throw error
            }
            try Data().write(to: marker)
        }
        progress(1.0)

        // Local-directory load: no downloader involved.
        container = try await VLMModelFactory.shared.loadContainer(
            from: dir, using: #huggingFaceTokenizerLoader())
        // Keep the Metal cache small; activations dominate anyway.
        MLX.GPU.set(cacheLimit: 20 * 1024 * 1024)
    }

    // MARK: Direct download (URLSession; bypasses the broken hub path)

    private struct TreeEntry: Decodable {
        let type: String
        let path: String
        let size: Int64?
    }

    private static func fetchAllFiles(
        into dir: URL,
        watch: DownloadWatch,
        progress: @Sendable @escaping (Double) -> Void
    ) async throws {
        let api = URL(string: "https://huggingface.co/api/models/\(modelID)/tree/main")!
        let (data, resp) = try await URLSession.shared.data(from: api)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        let wanted: Set<String> = ["safetensors", "json", "txt"]
        let files = try JSONDecoder().decode([TreeEntry].self, from: data)
            .filter { $0.type == "file" }
            .filter { wanted.contains(($0.path as NSString).pathExtension) }
        guard !files.isEmpty else { throw URLError(.resourceUnavailable) }
        let totalBytes = max(files.reduce(Int64(0)) { $0 + ($1.size ?? 0) }, 1)

        var doneBytes: Int64 = 0
        for file in files {
            try Task.checkCancellation()
            let dest = dir.appendingPathComponent(file.path)
            if let size = try? FileManager.default
                .attributesOfItem(atPath: dest.path)[.size] as? Int64,
                size == file.size
            {
                doneBytes += file.size ?? 0
                let frac = Double(doneBytes) / Double(totalBytes)
                if watch.tick(frac) { progress(frac) }
                continue
            }
            let src = URL(
                string: "https://huggingface.co/\(modelID)/resolve/main/\(file.path)")!
            let base = doneBytes
            try await streamDownload(from: src, to: dest) { written in
                let frac = Double(base + written) / Double(totalBytes)
                if watch.tick(frac) { progress(frac) }
            }
            doneBytes += file.size ?? 0
        }
    }

    /// Stream a file to disk with incremental byte progress. Writes to a
    /// .part file and moves atomically, so an interrupted transfer never
    /// leaves a plausible-looking truncated file behind.
    private static func streamDownload(
        from src: URL,
        to dest: URL,
        onBytes: (Int64) -> Void
    ) async throws {
        let tmp = dest.appendingPathExtension("part")
        FileManager.default.createFile(atPath: tmp.path, contents: nil)
        let handle = try FileHandle(forWritingTo: tmp)
        defer { try? handle.close() }

        let (bytes, resp) = try await URLSession.shared.bytes(from: src)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        var buffer = Data()
        buffer.reserveCapacity(1 << 20)
        var written: Int64 = 0
        for try await byte in bytes {
            buffer.append(byte)
            if buffer.count >= 1 << 20 {
                try handle.write(contentsOf: buffer)
                written += Int64(buffer.count)
                buffer.removeAll(keepingCapacity: true)
                onBytes(written)
            }
        }
        if !buffer.isEmpty {
            try handle.write(contentsOf: buffer)
            written += Int64(buffer.count)
            onBytes(written)
        }
        try handle.close()
        if FileManager.default.fileExists(atPath: dest.path) {
            try FileManager.default.removeItem(at: dest)
        }
        try FileManager.default.moveItem(at: tmp, to: dest)
    }

    func describe(_ pixelBuffer: CVPixelBuffer) async throws
        -> (text: String, latencyMs: Double)
    {
        guard Self.memoryOK() else { throw SceneDescribeError.lowMemory }
        guard ProcessInfo.processInfo.thermalState.rawValue
            < ProcessInfo.ThermalState.serious.rawValue
        else { throw SceneDescribeError.tooHot }
        if container == nil {
            guard Self.isDownloaded else { throw SceneDescribeError.notDownloaded }
            try await download(progress: { _ in })
        }
        guard let container else { throw SceneDescribeError.notDownloaded }

        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        let t0 = CFAbsoluteTimeGetCurrent()
        let text: String = try await container.perform { context in
            var input = UserInput(chat: [
                .system(Self.prompt),
                .user("Describe the scene.", images: [.ciImage(ciImage)]),
            ])
            input.processing.resize = CGSize(width: 512, height: 512)
            let prepared = try await context.processor.prepare(input: input)
            let stream = try MLXLMCommon.generate(
                input: prepared,
                parameters: GenerateParameters(maxTokens: 90, temperature: 0.0),
                context: context
            )
            var out = ""
            for await generation in stream {
                if let chunk = generation.chunk { out += chunk }
            }
            return out
        }
        let latencyMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000
        return (text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines), latencyMs)
    }

    func unload() {
        container = nil
        MLX.GPU.clearCache()
    }
}
