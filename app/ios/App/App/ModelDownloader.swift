//
//  ModelDownloader.swift
//
//  Shared on-demand model download engine: direct URLSession streaming of
//  HuggingFace repo files. Extracted from SceneDescriber so the scene
//  describer, depth estimator, and any future model consumer share one
//  implementation of the load-bearing details:
//    - direct byte streaming (swift-huggingface 0.9.0's large-file path
//      stalls at 0 bytes -- reproduced on macOS against a healthy CDN)
//    - .part files moved atomically, so an interrupted transfer never
//      leaves a plausible-looking truncated file
//    - size-verified skip of already-complete files (resume for free)
//    - a stall watchdog (90 s with zero byte progress cancels, so the UI
//      speaks a retry message instead of hanging forever)
//

import Foundation

enum ModelDownloadError: LocalizedError {
    case stalled

    var errorDescription: String? {
        switch self {
        case .stalled:
            return "The download stalled. Check your connection and try again — it resumes where it left off."
        }
    }
}

/// Thread-safe download progress bookkeeping: throttles callbacks to
/// meaningful deltas (the raw handler fires per network chunk), logs a
/// diagnostic line every few seconds, and tracks the last time the
/// fraction actually advanced so a stall can be detected.
final class DownloadWatch: @unchecked Sendable {
    private let lock = NSLock()
    private var lastFraction: Double = -1
    private var lastChangeAt = CFAbsoluteTimeGetCurrent()
    private var lastForwarded: Double = -1
    private var lastLogAt: CFAbsoluteTime = 0
    private let label: String

    init(label: String) {
        self.label = label
    }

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
            NSLog("[%@] download %.2f%%", label, f * 100)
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
        // Once the bytes are in, any post-processing (weight load, CoreML
        // compile) legitimately reports no progress -- never a stall.
        if lastFraction >= 0.999 { return 0 }
        return CFAbsoluteTimeGetCurrent() - lastChangeAt
    }
}

enum ModelDownloader {
    private struct TreeEntry: Decodable {
        let type: String
        let path: String
        let size: Int64?
    }

    /// Download every matching file of a HuggingFace repo into `dir`,
    /// preserving repo-relative paths (nested .mlpackage directories work),
    /// with size-verified skip, stall watchdog, and throttled progress.
    /// `recursive` must be true for repos with subdirectories.
    static func fetchRepo(
        repoID: String,
        into dir: URL,
        wantedExtensions: Set<String>,
        recursive: Bool = false,
        pathPrefix: String? = nil,
        label: String = "ModelDownloader",
        progress: @Sendable @escaping (Double) -> Void
    ) async throws {
        let watch = DownloadWatch(label: label)
        let work = Task {
            try await fetchAllFiles(
                repoID: repoID, into: dir, wantedExtensions: wantedExtensions,
                recursive: recursive, pathPrefix: pathPrefix, watch: watch,
                progress: progress)
        }
        let watchdog = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                if watch.stalledSeconds > 90 {
                    NSLog("[%@] download stalled; cancelling", label)
                    work.cancel()
                    break
                }
            }
        }
        defer { watchdog.cancel() }
        do {
            try await work.value
        } catch {
            if work.isCancelled { throw ModelDownloadError.stalled }
            throw error
        }
    }

    private static func fetchAllFiles(
        repoID: String,
        into dir: URL,
        wantedExtensions: Set<String>,
        recursive: Bool,
        pathPrefix: String?,
        watch: DownloadWatch,
        progress: @Sendable @escaping (Double) -> Void
    ) async throws {
        var apiURL = "https://huggingface.co/api/models/\(repoID)/tree/main"
        if recursive { apiURL += "?recursive=true" }
        let (data, resp) = try await URLSession.shared.data(from: URL(string: apiURL)!)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        let files = try JSONDecoder().decode([TreeEntry].self, from: data)
            .filter { $0.type == "file" }
            .filter { pathPrefix == nil || $0.path.hasPrefix(pathPrefix!) }
            .filter { wantedExtensions.contains(($0.path as NSString).pathExtension) }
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
            try FileManager.default.createDirectory(
                at: dest.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            let src = URL(
                string: "https://huggingface.co/\(repoID)/resolve/main/\(file.path)")!
            let base = doneBytes
            try await streamDownload(from: src, to: dest) { written in
                let frac = Double(base + written) / Double(totalBytes)
                if watch.tick(frac) { progress(frac) }
            }
            doneBytes += file.size ?? 0
        }
    }

    /// A file to fetch with fetchFiles: absolute source URL, destination
    /// path relative to the target directory, and expected byte size.
    struct RemoteFile {
        let url: URL
        let relativePath: String
        let size: Int64
    }

    /// Download an explicit file list (static hosting, e.g. raw GitHub
    /// files) with the same size-verified skip, .part atomicity, stall
    /// watchdog, and throttled progress as fetchRepo.
    static func fetchFiles(
        _ files: [RemoteFile],
        into dir: URL,
        label: String = "ModelDownloader",
        progress: @Sendable @escaping (Double) -> Void
    ) async throws {
        let watch = DownloadWatch(label: label)
        let work = Task {
            let totalBytes = max(files.reduce(Int64(0)) { $0 + $1.size }, 1)
            var doneBytes: Int64 = 0
            for file in files {
                try Task.checkCancellation()
                let dest = dir.appendingPathComponent(file.relativePath)
                if let size = try? FileManager.default
                    .attributesOfItem(atPath: dest.path)[.size] as? Int64,
                    size == file.size
                {
                    doneBytes += file.size
                    let frac = Double(doneBytes) / Double(totalBytes)
                    if watch.tick(frac) { progress(frac) }
                    continue
                }
                try FileManager.default.createDirectory(
                    at: dest.deletingLastPathComponent(),
                    withIntermediateDirectories: true)
                let base = doneBytes
                try await streamDownload(from: file.url, to: dest) { written in
                    let frac = Double(base + written) / Double(totalBytes)
                    if watch.tick(frac) { progress(frac) }
                }
                doneBytes += file.size
            }
        }
        let watchdog = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                if watch.stalledSeconds > 90 {
                    NSLog("[%@] download stalled; cancelling", label)
                    work.cancel()
                    break
                }
            }
        }
        defer { watchdog.cancel() }
        do {
            try await work.value
        } catch {
            if work.isCancelled { throw ModelDownloadError.stalled }
            throw error
        }
    }

    /// Stream a file to disk with incremental byte progress. Writes to a
    /// .part file and moves atomically.
    static func streamDownload(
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
}
