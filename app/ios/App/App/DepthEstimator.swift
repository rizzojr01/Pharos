//
//  DepthEstimator.swift
//
//  On-device metric depth estimation: Ultralytics YOLO26-depth exported
//  to Core ML (see convert_depth_to_coreml.py at the repo root). Runs
//  alongside PathScout's segmentation on the same camera frame so the
//  guidance phrases can carry distances ("Obstacle ahead, about 12 feet").
//  Two downloadable variants (nano/small) for field comparison; models
//  are fetched on demand from the HuggingFace hosting repo and compiled
//  on device (Core ML compile is cached; the .mlpackage is kept so an OS
//  update that invalidates the cache triggers a silent recompile instead
//  of a re-download).
//
//  LICENSE: YOLO26 weights are AGPL-3.0 — fine for this research
//  prototype; commercial distribution requires an Ultralytics Enterprise
//  license.
//
//  Threading: inference is confined to PathScout's inferenceQueue (scans
//  are already serialized there and depth runs inline in the scan);
//  download/compile are async and touch only per-variant directories.
//

import CoreML
import Foundation
import Vision

enum DepthModelVariant: String, CaseIterable {
    case nano
    case small
    case medium
    case large

    var packageName: String {
        switch self {
        case .nano:   return "PharosDepthN"
        case .small:  return "PharosDepthS"
        case .medium: return "PharosDepthM"
        case .large:  return "PharosDepthL"
        }
    }

    var sizeLabel: String {
        switch self {
        case .nano:   return "13 MB"
        case .small:  return "27 MB"
        case .medium: return "45 MB"
        case .large:  return "53 MB"
        }
    }
}

enum DepthEstimatorError: LocalizedError {
    case notDownloaded
    case compileFailed
    case badOutput

    var errorDescription: String? {
        switch self {
        case .notDownloaded: return "Depth model is not downloaded yet."
        case .compileFailed: return "The depth model could not be prepared. Try re-downloading it."
        case .badOutput: return "The depth model returned an unexpected result."
        }
    }
}

/// Square metric depth map in the letterboxed model space (matches the
/// segmentation letterbox geometry, see PathScoutPlugin's samplers).
struct DepthMap {
    /// Row-major side x side, meters.
    let values: [Float]
    let side: Int
    let latencyMs: Double
}

final class DepthEstimator {
    /// The exported .mlpackage trees (~35 MB total) are served by the
    /// pharos-nl Fly app (proxy/models/, baked into its image) — the app
    /// repo is private, so raw.githubusercontent cannot host them.
    /// manifest.json lists per-variant files + sizes; re-exporting means
    /// re-staging proxy/models and redeploying pharos-nl.
    static let hostBase = "https://pharos-nl.fly.dev/models/depth/"

    /// Model input/output side (export fixed at 768).
    static let modelSide = 768

    /// Whether the exported graph emits log-depth needing expf(), or
    /// meters directly. Pinned by convert_depth_to_coreml.py's verification
    /// output — update BOTH together if a re-export changes the verdict.
    static let outputIsLogDepth = false

    /// Plausible metric range (spec: unbounded log-depth head ~0.02-150 m).
    /// Samples outside it are treated as invalid.
    static let minValidM: Float = 0.02
    static let maxValidM: Float = 150.0

    private let lock = NSLock()
    private var visionModel: VNCoreMLModel?
    private var loadedVariant: DepthModelVariant?

    // MARK: Storage

    /// Application Support/DepthEstimator/<variant>, iCloud-backup-excluded.
    private static func variantDir(_ variant: DepthModelVariant) throws -> URL {
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true
        ).appendingPathComponent("DepthEstimator", isDirectory: true)
            .appendingPathComponent(variant.rawValue, isDirectory: true)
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

    private static let completeMarker = ".complete"

    static func isDownloaded(_ variant: DepthModelVariant) -> Bool {
        guard let dir = try? variantDir(variant) else { return false }
        return FileManager.default.fileExists(
            atPath: dir.appendingPathComponent(completeMarker).path)
    }

    static func delete(_ variant: DepthModelVariant) {
        guard let dir = try? variantDir(variant) else { return }
        try? FileManager.default.removeItem(at: dir)
    }

    // MARK: Download + compile

    /// Download the variant's .mlpackage tree and compile it. The
    /// .complete marker is written only after a successful compile, so
    /// "downloaded" always means "ready to load". Size-verified resume
    /// and the stall watchdog come from ModelDownloader.
    func download(
        _ variant: DepthModelVariant,
        progress: @Sendable @escaping (Double) -> Void
    ) async throws {
        let dir = try Self.variantDir(variant)
        let marker = dir.appendingPathComponent(Self.completeMarker)
        if FileManager.default.fileExists(atPath: marker.path) {
            progress(1.0)
            return
        }
        // Manifest lists each variant's files + sizes (size-verified skip
        // and progress totals both need them).
        struct ManifestFile: Decodable { let path: String; let size: Int64 }
        struct ManifestEntry: Decodable { let package: String; let files: [ManifestFile] }
        // The manifest is a mutable index (new variants appear over time):
        // never serve it from the URL cache, or a stale copy makes fresh
        // variants look nonexistent (resourceUnavailable, -1008).
        var manifestReq = URLRequest(url: URL(string: Self.hostBase + "manifest.json")!)
        manifestReq.cachePolicy = .reloadIgnoringLocalCacheData
        let (data, resp) = try await URLSession.shared.data(for: manifestReq)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        let manifest = try JSONDecoder().decode([String: ManifestEntry].self, from: data)
        guard let entry = manifest[variant.rawValue] else {
            throw URLError(.resourceUnavailable)
        }
        let files = entry.files.map {
            ModelDownloader.RemoteFile(
                url: URL(string: Self.hostBase + $0.path)!,
                relativePath: $0.path,
                size: $0.size)
        }
        // Reserve the last 5% of the progress bar for the compile.
        try await ModelDownloader.fetchFiles(
            files, into: dir, label: "DepthEstimator"
        ) { f in progress(f * 0.95) }
        try Self.compile(variant, in: dir)
        try Data().write(to: marker)
        progress(1.0)
    }

    private static func compile(_ variant: DepthModelVariant, in dir: URL) throws {
        let pkg = dir.appendingPathComponent("\(variant.packageName).mlpackage")
        let compiled = dir.appendingPathComponent("\(variant.packageName).mlmodelc")
        if FileManager.default.fileExists(atPath: compiled.path) {
            try FileManager.default.removeItem(at: compiled)
        }
        NSLog("[DepthEstimator] compiling %@", pkg.lastPathComponent)
        let tmp: URL
        do {
            tmp = try MLModel.compileModel(at: pkg)
        } catch {
            NSLog("[DepthEstimator] compile failed: %@", "\(error)")
            throw DepthEstimatorError.compileFailed
        }
        try FileManager.default.moveItem(at: tmp, to: compiled)
    }

    // MARK: Load / unload

    /// Load (or switch to) a variant. Cheap no-op when already loaded.
    /// On a load failure after an OS update, recompiles from the kept
    /// .mlpackage before giving up.
    func load(_ variant: DepthModelVariant) throws {
        lock.lock()
        defer { lock.unlock() }
        if loadedVariant == variant, visionModel != nil { return }
        visionModel = nil
        loadedVariant = nil
        guard Self.isDownloaded(variant) else { throw DepthEstimatorError.notDownloaded }
        let dir = try Self.variantDir(variant)
        let compiled = dir.appendingPathComponent("\(variant.packageName).mlmodelc")
        let config = MLModelConfiguration()
        config.computeUnits = .all
        var model: MLModel
        do {
            model = try MLModel(contentsOf: compiled, configuration: config)
        } catch {
            // OS update can invalidate compiled models; recompile once.
            NSLog("[DepthEstimator] load failed, recompiling: %@", "\(error)")
            try Self.compile(variant, in: dir)
            model = try MLModel(contentsOf: compiled, configuration: config)
        }
        visionModel = try VNCoreMLModel(for: model)
        loadedVariant = variant
        NSLog("[DepthEstimator] loaded %@", variant.rawValue)
    }

    func unload() {
        lock.lock()
        defer { lock.unlock() }
        visionModel = nil
        loadedVariant = nil
    }

    var currentVariant: DepthModelVariant? {
        lock.lock()
        defer { lock.unlock() }
        return loadedVariant
    }

    // MARK: Inference

    /// Estimate metric depth for a portrait BGRA frame. Uses the same
    /// Vision .scaleFit letterbox as the segmentation model, so mask-space
    /// coordinates map to depth-space by pure scaling.
    func estimateDepth(_ pixelBuffer: CVPixelBuffer) -> DepthMap? {
        lock.lock()
        let model = visionModel
        lock.unlock()
        guard let model else { return nil }

        let t0 = CFAbsoluteTimeGetCurrent()
        let request = VNCoreMLRequest(model: model)
        request.imageCropAndScaleOption = .scaleFit
        let handler = VNImageRequestHandler(
            cvPixelBuffer: pixelBuffer, orientation: .up, options: [:])
        do {
            try handler.perform([request])
        } catch {
            NSLog("[DepthEstimator] inference failed: %@", "\(error)")
            return nil
        }

        // Identify the depth output by shape: a single-channel side x side
        // multiarray (coremltools auto-names outputs var_NNNN).
        let side = Self.modelSide
        guard
            let obs = request.results?
                .compactMap({ $0 as? VNCoreMLFeatureValueObservation })
                .first(where: { obs in
                    guard let arr = obs.featureValue.multiArrayValue else { return false }
                    let dims = arr.shape.map { $0.intValue }.filter { $0 > 1 }
                    return dims == [side, side]
                }),
            let arr = obs.featureValue.multiArrayValue
        else {
            NSLog("[DepthEstimator] no %dx%d output in results", side, side)
            return nil
        }

        let count = side * side
        var values = [Float](repeating: 0, count: count)
        if arr.dataType == .float32 {
            let ptr = arr.dataPointer.assumingMemoryBound(to: Float32.self)
            for i in 0..<count { values[i] = ptr[i] }
        } else {
            for i in 0..<count { values[i] = arr[i].floatValue }
        }
        if Self.outputIsLogDepth {
            for i in 0..<count { values[i] = expf(values[i]) }
        }
        let latencyMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000
        return DepthMap(values: values, side: side, latencyMs: latencyMs)
    }
}
