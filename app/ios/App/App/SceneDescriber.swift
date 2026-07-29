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
            do {
                try await ModelDownloader.fetchRepo(
                    repoID: Self.modelID, into: dir,
                    wantedExtensions: ["safetensors", "json", "txt"],
                    label: "SceneDescriber", progress: progress)
            } catch is ModelDownloadError {
                throw SceneDescribeError.downloadStalled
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
