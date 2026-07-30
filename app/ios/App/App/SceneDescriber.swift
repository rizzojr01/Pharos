//
//  SceneDescriber.swift
//
//  On-device scene description for blind pedestrians. Two selectable
//  models, downloaded on demand (never bundled) into Application Support,
//  excluded from iCloud backup:
//
//    - SmolVLM2-500M (default): Apache 2.0, ~620 MB, pure MLX.
//    - FastVLM-0.5B ("research"): Apple ML Research License — RESEARCH
//      USE ONLY, must be removed from any commercial build. ~1.8 GB;
//      hybrid CoreML vision encoder + MLX Qwen2 LLM (see FastVLM.swift,
//      vendored from apple/ml-fastvlm).
//
//  Both run the IDENTICAL prompt and generation parameters so field
//  comparisons measure the models, not the configs. An actor gives
//  single-flight for free: concurrent describe() calls from the JS side
//  serialize instead of racing the GPU. Switching models unloads the
//  other first — two resident VLMs would jetsam 4-6 GB phones.
//

import CoreImage
import CoreML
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
    case prepareFailed

    var errorDescription: String? {
        switch self {
        case .notDownloaded: return "Scene describer model is not downloaded yet."
        case .downloadStalled:
            return "The download stalled. Check your connection and try again — it resumes where it left off."
        case .lowMemory: return "Not enough free memory to describe right now."
        case .tooHot: return "The phone is too warm. Try again in a minute."
        case .prepareFailed: return "The model could not be prepared. Try re-downloading it."
        }
    }
}

/// Selectable describer models. Raw values cross the JS bridge.
enum DescriberModelKind: String, CaseIterable {
    case smolvlm2
    case fastvlm05b

    var spec: DescriberModelSpec {
        switch self {
        case .smolvlm2:
            // 8-bit language model with a full-precision vision encoder
            // (vision quantizes badly): 620 MB on disk vs 1.02 GB bf16.
            return DescriberModelSpec(
                repoID: "mlx-community/SmolVLM2-500M-Video-Instruct-mlx-8bit-skip-vision",
                // Keeps the pre-multi-model directory name so existing
                // installs' downloads stay valid — no migration.
                subdir: "model",
                wantedExtensions: ["safetensors", "json", "txt"],
                recursive: false,
                minFreeMemoryBytes: 1_200 * 1024 * 1024,
                resize: CGSize(width: 512, height: 512),
                sizeLabel: "600 MB",
                needsVisionCompile: false)
        case .fastvlm05b:
            // fp16 is the only official 0.5B export (int8 exists only for
            // 1.5B). safetensors 1.27 GB + fastvithd.mlpackage 0.5 GB.
            // 2.4 GB floor: fp16 weights + CoreML encoder + KV peak
            // ~2.2-2.6 GB — 4 GB iPhones will (correctly) report memoryOK
            // false. The nested mlpackage needs the recursive tree listing;
            // "bin"/"mlmodel" pull its weight + spec files.
            return DescriberModelSpec(
                repoID: "apple/FastVLM-0.5B-fp16",
                subdir: "fastvlm-0.5b-fp16",
                wantedExtensions: ["safetensors", "json", "txt", "bin", "mlmodel"],
                recursive: true,
                minFreeMemoryBytes: 2_400 * 1024 * 1024,
                // FastVLM's processor owns its 1024 pipeline; no override.
                resize: nil,
                sizeLabel: "1.8 GB",
                needsVisionCompile: true)
        }
    }
}

struct DescriberModelSpec {
    let repoID: String
    let subdir: String
    let wantedExtensions: Set<String>
    let recursive: Bool
    let minFreeMemoryBytes: UInt64
    let resize: CGSize?
    let sizeLabel: String
    /// FastVLM's fastvithd.mlpackage must be CoreML-compiled once after
    /// download; the .complete marker is only written after that succeeds.
    let needsVisionCompile: Bool
}

actor SceneDescriber {
    /// Model-coupled prompt: left-to-right ordering is the product
    /// contract; the explicit bans (mood, color, scenery, guessing) fight
    /// a small model's tendency to add decorative "flair" that wastes a
    /// blind listener's time. SHARED by both models on purpose.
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

    /// Selected model. Switching unloads the previous one (memory bound).
    private(set) var activeKind: DescriberModelKind = .smolvlm2
    private var container: ModelContainer?
    private var containerKind: DescriberModelKind?
    /// FastVLM registers custom model/processor types into the shared
    /// factory exactly once per process.
    private static var fastVLMRegistered = false

    func setModel(_ kind: DescriberModelKind) {
        guard kind != activeKind || containerKind != kind else {
            activeKind = kind
            return
        }
        if containerKind != kind {
            container = nil
            containerKind = nil
            MLX.GPU.clearCache()
        }
        activeKind = kind
    }

    /// Application Support/SceneDescriber, excluded from iCloud backup —
    /// gigabytes of re-downloadable weights don't belong in backups.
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

    private static func modelDir(_ kind: DescriberModelKind) throws -> URL {
        try downloadBase().appendingPathComponent(kind.spec.subdir, isDirectory: true)
    }

    /// Written after download AND any post-processing (CoreML compile)
    /// succeed — "downloaded" always means "ready to load".
    private static let completeMarker = ".complete"

    nonisolated static func isDownloaded(_ kind: DescriberModelKind) -> Bool {
        guard let dir = try? modelDir(kind) else { return false }
        return FileManager.default.fileExists(
            atPath: dir.appendingPathComponent(completeMarker).path)
    }

    nonisolated static func memoryOK(_ kind: DescriberModelKind) -> Bool {
        os_proc_available_memory() > Int(kind.spec.minFreeMemoryBytes)
    }

    /// Download missing snapshot files for `kind` (size-verified resume via
    /// ModelDownloader) and load it. Also the load-from-disk path when
    /// already downloaded — no network traffic then.
    func download(
        _ kind: DescriberModelKind? = nil,
        progress: @Sendable @escaping (Double) -> Void
    ) async throws {
        let kind = kind ?? activeKind
        if containerKind == kind, container != nil { return }
        let spec = kind.spec
        let dir = try Self.modelDir(kind)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let marker = dir.appendingPathComponent(Self.completeMarker)

        if !FileManager.default.fileExists(atPath: marker.path) {
            do {
                try await ModelDownloader.fetchRepo(
                    repoID: spec.repoID, into: dir,
                    wantedExtensions: spec.wantedExtensions,
                    recursive: spec.recursive,
                    label: "SceneDescriber"
                ) { f in progress(spec.needsVisionCompile ? f * 0.95 : f) }
            } catch is ModelDownloadError {
                throw SceneDescribeError.downloadStalled
            }
            if spec.needsVisionCompile {
                try Self.compileVisionEncoder(in: dir)
            }
            try Data().write(to: marker)
        }
        progress(1.0)
        try await load(kind)
    }

    /// Compile fastvithd.mlpackage -> fastvithd.mlmodelc (kept package
    /// enables silent recompile after OS updates; FastVLM.swift's loader
    /// prefers the compiled model and recompiles itself if it is missing).
    private static func compileVisionEncoder(in dir: URL) throws {
        let pkg = dir.appendingPathComponent("fastvithd.mlpackage")
        let compiled = dir.appendingPathComponent("fastvithd.mlmodelc")
        if FileManager.default.fileExists(atPath: compiled.path) { return }
        NSLog("[SceneDescriber] compiling fastvithd.mlpackage")
        do {
            let tmp = try MLModel.compileModel(at: pkg)
            try FileManager.default.moveItem(at: tmp, to: compiled)
        } catch {
            NSLog("[SceneDescriber] vision compile failed: %@", "\(error)")
            throw SceneDescribeError.prepareFailed
        }
    }

    private func load(_ kind: DescriberModelKind) async throws {
        if containerKind == kind, container != nil { return }
        container = nil
        containerKind = nil
        let dir = try Self.modelDir(kind)
        if kind.spec.needsVisionCompile {
            if !Self.fastVLMRegistered {
                FastVLM.register(modelFactory: VLMModelFactory.shared)
                Self.fastVLMRegistered = true
            }
            // Tell the vendored vision-encoder loader exactly where the
            // downloaded fastvithd model lives (avoids its fallback scan).
            FastVLM.modelDirectory = dir
        }
        container = try await VLMModelFactory.shared.loadContainer(
            from: dir, using: #huggingFaceTokenizerLoader())
        containerKind = kind
        // Keep the Metal cache small; activations dominate anyway.
        MLX.GPU.set(cacheLimit: 20 * 1024 * 1024)
    }

    func describe(_ pixelBuffer: CVPixelBuffer) async throws
        -> (text: String, latencyMs: Double, model: String)
    {
        let kind = activeKind
        guard Self.memoryOK(kind) else { throw SceneDescribeError.lowMemory }
        guard ProcessInfo.processInfo.thermalState.rawValue
            < ProcessInfo.ThermalState.serious.rawValue
        else { throw SceneDescribeError.tooHot }
        if containerKind != kind || container == nil {
            guard Self.isDownloaded(kind) else { throw SceneDescribeError.notDownloaded }
            try await load(kind)
        }
        guard let container else { throw SceneDescribeError.notDownloaded }

        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        let resize = kind.spec.resize
        let t0 = CFAbsoluteTimeGetCurrent()
        let text: String = try await container.perform { context in
            var input = UserInput(chat: [
                .system(Self.prompt),
                .user("Describe the scene.", images: [.ciImage(ciImage)]),
            ])
            if let resize { input.processing.resize = resize }
            let prepared = try await context.processor.prepare(input: input)
            // 140 is a safety net, not a style control: the prompt keeps
            // descriptions to three short sentences, but a 90-token cap
            // truncated longer ones MID-sentence (field report). The
            // trailing-fragment trim below handles the rare overrun.
            let stream = try MLXLMCommon.generate(
                input: prepared,
                parameters: GenerateParameters(maxTokens: 140, temperature: 0.0),
                context: context
            )
            var out = ""
            for await generation in stream {
                if let chunk = generation.chunk { out += chunk }
            }
            return out
        }
        let latencyMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000
        NSLog("[SceneDescriber] model=%@ latency=%.0fms", kind.rawValue, latencyMs)
        var out = text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
        // If the token cap still truncated mid-sentence, speak only the
        // complete sentences -- a clean stop beats a dangling fragment.
        if let lastEnd = out.rangeOfCharacter(from: CharacterSet(charactersIn: ".!?"), options: .backwards) {
            if lastEnd.upperBound < out.endIndex {
                out = String(out[..<lastEnd.upperBound])
            }
        }
        return (out, latencyMs, kind.rawValue)
    }

    func unload() {
        container = nil
        containerKind = nil
        MLX.GPU.clearCache()
    }
}
