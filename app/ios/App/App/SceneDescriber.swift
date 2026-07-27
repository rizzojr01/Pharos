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
    case lowMemory
    case tooHot

    var errorDescription: String? {
        switch self {
        case .notDownloaded: return "Scene describer model is not downloaded yet."
        case .lowMemory: return "Not enough free memory to describe right now."
        case .tooHot: return "The phone is too warm. Try again in a minute."
        }
    }
}

actor SceneDescriber {
    /// Pinned model snapshot (Apache 2.0). 4-bit MLX conversion of
    /// SmolVLM2-500M-Video-Instruct, the HuggingSnap-proven build.
    static let modelID = "mlx-community/SmolVLM2-500M-Video-Instruct-mlx"

    /// Model-coupled prompt: left-to-right ordering is the product
    /// contract, pedestrian-safety salience keeps it useful, and the
    /// "do not guess" clause suppresses hallucinated confidence.
    static let prompt = """
        You are assisting a blind pedestrian. Describe the scene in front of \
        them in two or three short sentences, ordered strictly left to right: \
        first what is to their left, then what is directly ahead, then what is \
        to their right. Mention only things that are clearly visible and \
        matter to walking: people, vehicles, obstacles, curbs, steps, poles, \
        the path surface, and where the walkable path leads. Be concrete and \
        brief. Do not guess, do not describe the photo itself, and do not give \
        advice.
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

    /// True once a snapshot exists on disk (HF hub cache layout:
    /// <base>/models--org--name/snapshots/<hash>/...). A false negative is
    /// harmless — "downloading" an already-cached model completes from disk
    /// instantly.
    nonisolated static var isDownloaded: Bool {
        guard let base = try? downloadBase() else { return false }
        let repoDir = "models--" + modelID.replacingOccurrences(of: "/", with: "--")
        let snapshots = base
            .appendingPathComponent(repoDir, isDirectory: true)
            .appendingPathComponent("snapshots", isDirectory: true)
        let entries =
            (try? FileManager.default.contentsOfDirectory(atPath: snapshots.path)) ?? []
        return !entries.isEmpty
    }

    static func memoryOK() -> Bool {
        os_proc_available_memory() > Int(minFreeMemoryBytes)
    }

    /// Download missing snapshot files (HubApi resumes partial downloads)
    /// and load the model. Also the load-from-disk path when already
    /// downloaded — no network traffic in that case.
    func download(progress: @Sendable @escaping (Double) -> Void) async throws {
        if container != nil { return }
        let hub = HubClient(cache: HubCache(cacheDirectory: try Self.downloadBase()))
        container = try await VLMModelFactory.shared.loadContainer(
            from: #hubDownloader(hub),
            using: #huggingFaceTokenizerLoader(),
            configuration: ModelConfiguration(id: Self.modelID),
            progressHandler: { p in progress(p.fractionCompleted) }
        )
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
                parameters: GenerateParameters(maxTokens: 120, temperature: 0.0),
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
