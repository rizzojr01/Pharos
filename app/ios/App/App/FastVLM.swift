//
// For licensing see accompanying LICENSE file.
// Copyright (C) 2025 Apple Inc. All Rights Reserved.
//
// Vendored from apple/ml-fastvlm (app/FastVLM/FastVLM.swift) and ported from
// the mlx-swift-examples 2.21.x APIs to mlx-swift-lm 3.31.4:
//   - registry closures now receive config Data (not a URL) and live on actors
//   - UserInputProcessor.prepare(input:) is async; prompts come from
//     UserInput.prompt (.text / .messages / .chat with Chat.Message)
//   - attention uses attentionWithCacheUpdate + ScaledDotProductAttentionMaskMode
//   - LMInput.ProcessedImage(imageGridThw:) -> ProcessedImage(frames:)
//   - LoRAModel.loraLinearLayers() -> loraLayers
//   - the Xcode-generated `fastvithd` CoreML class is replaced with runtime
//     loading of fastvithd.mlpackage / fastvithd.mlmodelc from the model
//     directory (the directory that contains config.json).
//

import CoreImage
import CoreML
import Foundation
import MLX
import MLXLMCommon
import MLXNN
import MLXVLM

// FastVLM is Qwen2VL with a custom vision tower.

/// Errors surfaced by the vendored FastVLM implementation.
public enum FastVLMError: LocalizedError {
    case visionEncoderNotFound(String)
    case missingOutputFeature(String)
    case unexpectedFeatureShape(name: String, shape: [Int], expected: [Int])
    case unexpectedFeatureType(name: String, type: MLMultiArrayDataType)
    case invalidVisionInput(String)

    public var errorDescription: String? {
        switch self {
        case .visionEncoderNotFound(let details):
            return "FastVLM vision encoder (fastvithd) not found: \(details)"
        case .missingOutputFeature(let name):
            return "FastVLM vision encoder returned no '\(name)' output feature."
        case .unexpectedFeatureShape(let name, let shape, let expected):
            return
                "FastVLM vision encoder output '\(name)' has shape \(shape), expected \(expected)."
        case .unexpectedFeatureType(let name, let type):
            return
                "FastVLM vision encoder output '\(name)' has data type \(type.rawValue), expected float32."
        case .invalidVisionInput(let details):
            return "Invalid input for FastVLM vision encoder: \(details)"
        }
    }
}

// MARK: - Language

private enum Language {

    fileprivate class Attention: Module {

        let heads: Int
        let kvHeads: Int
        let headDim: Int
        let scale: Float

        @ModuleInfo(key: "q_proj") var wq: Linear
        @ModuleInfo(key: "k_proj") var wk: Linear
        @ModuleInfo(key: "v_proj") var wv: Linear
        @ModuleInfo(key: "o_proj") var wo: Linear

        @ModuleInfo(key: "rotary_emb") var rotaryEmbedding: RoPE

        public init(_ args: FastVLMConfiguration.TextConfiguration) {
            let dim = args.hiddenSize
            self.heads = args.attentionHeads
            self.kvHeads = args.kvHeads
            self.headDim = dim / heads
            self.scale = pow(Float(headDim), -0.5)

            self._wq.wrappedValue = Linear(dim, heads * headDim, bias: true)
            self._wk.wrappedValue = Linear(dim, kvHeads * headDim, bias: true)
            self._wv.wrappedValue = Linear(dim, kvHeads * headDim, bias: true)
            self._wo.wrappedValue = Linear(heads * headDim, dim, bias: false)

            self._rotaryEmbedding.wrappedValue = RoPE(
                dimensions: headDim, traditional: args.ropeTraditional, base: args.ropeTheta)
        }

        public func callAsFunction(
            _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
        ) -> MLXArray {
            let (B, L) = (x.dim(0), x.dim(1))

            var queries = wq(x)
            var keys = wk(x)
            var values = wv(x)

            // prepare the queries, keys and values for the attention computation
            queries = queries.reshaped(B, L, heads, headDim).transposed(0, 2, 1, 3)
            keys = keys.reshaped(B, L, kvHeads, headDim).transposed(0, 2, 1, 3)
            values = values.reshaped(B, L, kvHeads, headDim).transposed(0, 2, 1, 3)

            let offset = cache?.offset ?? 0
            queries = rotaryEmbedding(queries, offset: offset)
            keys = rotaryEmbedding(keys, offset: offset)

            let output = attentionWithCacheUpdate(
                queries: queries,
                keys: keys,
                values: values,
                cache: cache,
                scale: scale,
                mask: mask
            )
            .transposed(0, 2, 1, 3)
            .reshaped(B, L, -1)

            return wo(output)
        }
    }

    fileprivate class MLP: Module, UnaryLayer {

        @ModuleInfo(key: "gate_proj") var gate: Linear
        @ModuleInfo(key: "down_proj") var down: Linear
        @ModuleInfo(key: "up_proj") var up: Linear

        public init(dimensions: Int, hiddenDimensions: Int) {
            self._gate.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
            self._down.wrappedValue = Linear(hiddenDimensions, dimensions, bias: false)
            self._up.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
        }

        public func callAsFunction(_ x: MLXArray) -> MLXArray {
            down(silu(gate(x)) * up(x))
        }
    }

    fileprivate class FastVLMDecoderLayer: Module {

        @ModuleInfo(key: "self_attn") var attention: Attention
        let mlp: MLP

        @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
        @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

        public init(_ args: FastVLMConfiguration.TextConfiguration) {
            self._attention.wrappedValue = Attention(args)
            self.mlp = MLP(dimensions: args.hiddenSize, hiddenDimensions: args.intermediateSize)
            self._inputLayerNorm.wrappedValue = RMSNorm(
                dimensions: args.hiddenSize, eps: args.rmsNormEps)
            self._postAttentionLayerNorm.wrappedValue = RMSNorm(
                dimensions: args.hiddenSize, eps: args.rmsNormEps)
        }

        public func callAsFunction(
            _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
        ) -> MLXArray {
            var r = attention(inputLayerNorm(x), mask: mask, cache: cache)
            let h = x + r
            r = mlp(postAttentionLayerNorm(h))
            let out = h + r
            return out
        }
    }

    fileprivate class Qwen2Model: Module {

        @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding

        fileprivate let layers: [FastVLMDecoderLayer]
        fileprivate let norm: RMSNorm

        public init(_ args: FastVLMConfiguration.TextConfiguration) {
            precondition(args.vocabularySize > 0)

            self._embedTokens.wrappedValue = Embedding(
                embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)

            self.layers = (0 ..< args.hiddenLayers)
                .map { _ in
                    FastVLMDecoderLayer(args)
                }
            self.norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
        }

        public func callAsFunction(
            _ inputs: MLXArray?, cache: [KVCache]? = nil, inputEmbedding: MLXArray? = nil
        ) -> MLXArray {
            var h: MLXArray
            if let inputEmbedding {
                h = inputEmbedding
            } else if let inputs {
                h = embedTokens(inputs)
            } else {
                fatalError("one of inputs or inputEmbedding must be non-nil")
            }

            let mask = createAttentionMask(h: h, cache: cache?.first)

            for (i, layer) in layers.enumerated() {
                h = layer(h, mask: mask, cache: cache?[i])
            }

            return norm(h)
        }
    }

    fileprivate class LanguageModel: Module, KVCacheDimensionProvider {
        @ModuleInfo var model: Qwen2Model
        @ModuleInfo(key: "lm_head") var lmHead: Linear?

        var kvHeads: [Int]

        public init(_ args: FastVLMConfiguration.TextConfiguration) {
            self.model = Qwen2Model(args)

            if !args.tieWordEmbeddings {
                _lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
            }

            self.kvHeads = (0 ..< args.hiddenLayers).map { _ in args.kvHeads }
        }

        public func callAsFunction(
            _ inputs: MLXArray?, cache: [KVCache]? = nil, inputEmbedding: MLXArray? = nil
        ) -> LMOutput {
            var out = model(inputs, cache: cache, inputEmbedding: inputEmbedding)
            if let lmHead {
                out = lmHead(out)
            } else {
                out = model.embedTokens.asLinear(out)
            }
            return LMOutput(logits: out)
        }
    }
}

// MARK: - Vision

private enum Vision {

    /// Runtime-loaded CoreML FastViTHD vision encoder.
    ///
    /// Replaces the Xcode-generated `fastvithd` model class from the upstream
    /// demo app: the encoder ships as `fastvithd.mlpackage` inside the
    /// downloaded model snapshot (next to `config.json`). On first use, an
    /// existing `fastvithd.mlmodelc` in that directory is loaded directly;
    /// otherwise the package is compiled with `MLModel.compileModel(at:)`,
    /// the result is moved to `<dir>/fastvithd.mlmodelc`, and loaded.
    fileprivate class VisionModelCoreML {

        let lock = NSLock()
        var _model: MLModel?

        init() {
        }

        /// Directory containing `fastvithd.mlpackage` / `fastvithd.mlmodelc`:
        /// an explicit ``FastVLM/modelDirectory`` if the app set one,
        /// otherwise discovered by scanning Application Support for the
        /// downloaded snapshot.
        private func resolveModelDirectory() throws -> URL {
            if let directory = FastVLM.modelDirectory {
                return directory
            }
            if let directory = Self.discoverModelDirectory() {
                return directory
            }
            throw FastVLMError.visionEncoderNotFound(
                "set FastVLM.modelDirectory to the directory containing config.json and "
                    + "fastvithd.mlpackage, or download the model into Application Support first")
        }

        /// Search Application Support for a downloaded snapshot containing the
        /// vision encoder (compiled or not).
        private static func discoverModelDirectory() -> URL? {
            guard
                let base = FileManager.default.urls(
                    for: .applicationSupportDirectory, in: .userDomainMask
                ).first,
                let enumerator = FileManager.default.enumerator(
                    at: base, includingPropertiesForKeys: nil,
                    options: [.skipsHiddenFiles])
            else { return nil }

            var packageDirectory: URL? = nil
            for case let url as URL in enumerator {
                switch url.lastPathComponent {
                case "fastvithd.mlmodelc":
                    // prefer an already-compiled model
                    return url.deletingLastPathComponent()
                case "fastvithd.mlpackage":
                    packageDirectory = url.deletingLastPathComponent()
                    enumerator.skipDescendants()
                default:
                    break
                }
            }
            return packageDirectory
        }

        func load() throws -> MLModel {
            try lock.withLock {
                if let model = _model { return model }

                let directory = try resolveModelDirectory()
                let compiled = directory.appendingPathComponent("fastvithd.mlmodelc")

                if !FileManager.default.fileExists(atPath: compiled.path) {
                    let package = directory.appendingPathComponent("fastvithd.mlpackage")
                    guard FileManager.default.fileExists(atPath: package.path) else {
                        throw FastVLMError.visionEncoderNotFound(
                            "neither \(compiled.path) nor \(package.path) exists")
                    }
                    let temporary = try MLModel.compileModel(at: package)
                    do {
                        try FileManager.default.moveItem(at: temporary, to: compiled)
                    } catch {
                        // another process/thread may have won the race; only
                        // fail if the compiled model still is not there
                        if !FileManager.default.fileExists(atPath: compiled.path) {
                            throw error
                        }
                        try? FileManager.default.removeItem(at: temporary)
                    }
                }

                let configuration = MLModelConfiguration()
                configuration.computeUnits = .all
                let model = try MLModel(contentsOf: compiled, configuration: configuration)
                _model = model
                return model
            }
        }

        public func encode(_ image: MLXArray) throws -> MLXArray {
            let model = try load()

            guard image.ndim == 4, image.dim(0) == 1, image.dim(1) == 3 else {
                throw FastVLMError.invalidVisionInput(
                    "expected planar [1, 3, H, W] pixels, got shape \(image.shape)")
            }

            // MLMultiArray requires mutable input data
            var (data, strides) = {
                let arrayData = image.asType(.float32).asData(access: .noCopyIfContiguous)
                return (arrayData.data, arrayData.strides)
            }()

            let h = NSNumber(value: image.dim(2))
            let w = NSNumber(value: image.dim(3))

            return try data.withUnsafeMutableBytes { (ptr: UnsafeMutableRawBufferPointer) in
                // wrap the backing of the MLXArray
                let array = try MLMultiArray(
                    dataPointer: ptr.baseAddress!, shape: [1, 3, h, w], dataType: .float32,
                    strides: strides.map { .init(value: $0) })

                // inference
                let input = try MLDictionaryFeatureProvider(dictionary: ["images": array])
                let output = try model.prediction(from: input)

                guard let features = output.featureValue(for: "image_features")?.multiArrayValue
                else {
                    throw FastVLMError.missingOutputFeature("image_features")
                }
                guard features.shape.map({ $0.intValue }) == [1, 256, 3072] else {
                    throw FastVLMError.unexpectedFeatureShape(
                        name: "image_features",
                        shape: features.shape.map { $0.intValue },
                        expected: [1, 256, 3072])
                }
                guard features.dataType == .float32 else {
                    throw FastVLMError.unexpectedFeatureType(
                        name: "image_features", type: features.dataType)
                }
                return features.withUnsafeBytes { ptr in
                    MLXArray(ptr, [1, 256, 3072], type: Float32.self)
                }
            }
        }
    }

    fileprivate class VisionModel: Module {

        let model = VisionModelCoreML()

        public override init() {}

        public func callAsFunction(_ hiddenStates: MLXArray) throws -> MLXArray {
            try model.encode(hiddenStates)
        }
    }
}

// MARK: - Processor

/// FastVLM `UserInputProcessor`.
///
/// This is meant to be used with ``FastVLM`` and is typically created by ``VLMModelFactory``.
public struct FastVLMProcessor: UserInputProcessor {

    private let config: FastVLMProcessorConfiguration
    private let imageProcessingConfig: FastVLMPreProcessorConfiguration
    private let tokenizer: any MLXLMCommon.Tokenizer

    public init(_ config: FastVLMPreProcessorConfiguration, tokenizer: any MLXLMCommon.Tokenizer) {
        self.config = FastVLMProcessorConfiguration()
        self.imageProcessingConfig = config
        self.tokenizer = tokenizer
    }

    public func preprocess(image: CIImage, processing: UserInput.Processing?) throws -> (
        MLXArray, THW
    ) {
        // first apply the user requested resizing, etc. if any
        var image = MediaProcessing.apply(image, processing: processing)

        // image_processing_clip.py
        let size = MediaProcessing.fitIn(
            image.extent.size, shortestEdge: imageProcessingConfig.size.shortestEdge)
        image = MediaProcessing.resampleBicubic(image, to: size)

        image = MediaProcessing.centerCrop(
            image, size: imageProcessingConfig.cropSize.size)

        image = MediaProcessing.normalize(
            image, mean: imageProcessingConfig.imageMeanTuple,
            std: imageProcessingConfig.imageStdTuple)

        let array = MediaProcessingExtensions.asPlanarMLXArray(image)
        return (array, .init(0, array.dim(2), array.dim(3)))
    }

    /// Flatten the 3.x `UserInput.Prompt` (plain text, raw message
    /// dictionaries, or structured `Chat.Message`) into role/content pairs
    /// for the Qwen2 chat template below.
    private func messages(from prompt: UserInput.Prompt) -> [(role: String, content: String)] {
        switch prompt {
        case .text(let text):
            return [("user", text)]
        case .messages(let messages):
            return messages.map { message in
                (
                    (message["role"] as? String) ?? "user",
                    (message["content"] as? String) ?? ""
                )
            }
        case .chat(let messages):
            return messages.map { ($0.role.rawValue, $0.content) }
        }
    }

    public func prepare(prompt: UserInput.Prompt, imageTHW: THW?) -> String {
        var messages = self.messages(from: prompt)
        if messages.first?.role != "system" {
            messages.insert(("system", "You are a helpful assistant."), at: 0)
        }

        let lastIndex = messages.count - 1
        var lastMessage = messages[lastIndex].content

        // processing_llava.py
        if let imageTHW {
            let height = imageTHW.h
            let width = imageTHW.w
            let patchSize = config.patchSize

            var numImageTokens =
                (height / patchSize) * (width / patchSize) + config.numAdditionalImageTokens

            if config.visionFeatureSelectStrategy == .default {
                numImageTokens -= 1
            }

            lastMessage += Array(repeating: config.imageToken, count: numImageTokens)
                .joined()
        }

        messages[lastIndex].content = lastMessage

        return
            messages
            .map {
                "<|im_start|>\($0.role)\n\($0.content)<|im_end|>"
            }
            .joined(separator: "\n")
            + "\n<|im_start|>assistant\n"
    }

    public func prepare(input: UserInput) async throws -> LMInput {
        if input.images.isEmpty {
            // just a straight text prompt
            let prompt = prepare(prompt: input.prompt, imageTHW: nil)
            let promptTokens = tokenizer.encode(text: prompt)
            return LMInput(tokens: MLXArray(promptTokens))
        }

        if input.images.count > 1 {
            throw VLMError.singleImageAllowed
        }

        let (pixels, thw) = try preprocess(
            image: input.images[0].asCIImage(), processing: input.processing)
        let image = LMInput.ProcessedImage(pixels: pixels, frames: [thw])

        let prompt = prepare(prompt: input.prompt, imageTHW: thw)
        let promptTokens = tokenizer.encode(text: prompt)
        let promptArray = MLXArray(promptTokens).expandedDimensions(axis: 0)
        let mask = ones(like: promptArray).asType(.int8)

        return LMInput(text: .init(tokens: promptArray, mask: mask), image: image)
    }

}

// MARK: - Model

private class FastVLMMultiModalProjector: Module, UnaryLayer {

    @ModuleInfo(key: "linear_0") var linear0: Linear
    @ModuleInfo(key: "gelu") var gelu: GELU
    @ModuleInfo(key: "linear_2") var linear2: Linear

    public init(_ config: FastVLMConfiguration) {
        self._linear0.wrappedValue = Linear(
            config.visionConfiguration.hiddenSize,
            config.textConfiguration.hiddenSize,
            bias: true)
        self._gelu.wrappedValue = GELU()
        self._linear2.wrappedValue = Linear(
            config.textConfiguration.hiddenSize,
            config.textConfiguration.hiddenSize,
            bias: true)
    }

    public func callAsFunction(_ x: MLXArray) -> MLXArray {
        var x = linear0(x)
        x = gelu(x)
        x = linear2(x)
        return x
    }
}

/// FastVLM
///
/// This is typically created by ``VLMModelFactory``.
public class FastVLM: Module, VLMModel, KVCacheDimensionProvider {

    private static let modelDirectoryLock = NSLock()
    nonisolated(unsafe) private static var _modelDirectory: URL? = nil

    /// Directory that contains the downloaded snapshot (`config.json` and
    /// `fastvithd.mlpackage`). The 3.x `VLMModelFactory` registry closures
    /// receive only the configuration data, so the directory passed to
    /// `loadContainer(from:)` cannot be threaded through automatically; set
    /// this before loading if the model lives somewhere unusual. When `nil`,
    /// the vision encoder discovers the snapshot under Application Support.
    public static var modelDirectory: URL? {
        get { modelDirectoryLock.withLock { _modelDirectory } }
        set { modelDirectoryLock.withLock { _modelDirectory = newValue } }
    }

    /// Register the FastVLM model type ("llava_qwen2") and processor type
    /// ("LlavaProcessor") with the factory, replacing any built-in creators
    /// so that Apple's fp16 exports (CoreML vision encoder + MLX LLM) load.
    ///
    /// The 3.x registries are actors; this synchronous wrapper blocks briefly
    /// until both registrations complete so a subsequent
    /// `loadContainer(from:)` is guaranteed to see them.
    static public func register(modelFactory: VLMModelFactory) {
        let registered = DispatchSemaphore(value: 0)
        Task {
            await modelFactory.typeRegistry.registerModelType("llava_qwen2") { configuration in
                let configuration = try JSONDecoder().decode(
                    FastVLMConfiguration.self, from: configuration)
                return FastVLM(configuration)
            }

            await modelFactory.processorRegistry.registerProcessorType("LlavaProcessor") {
                configuration, tokenizer in
                let configuration = try JSONDecoder().decode(
                    FastVLMPreProcessorConfiguration.self, from: configuration)
                return FastVLMProcessor(configuration, tokenizer: tokenizer)
            }

            registered.signal()
        }
        registered.wait()
    }

    @ModuleInfo(key: "vision_tower") private var visionModel: Vision.VisionModel
    @ModuleInfo(key: "language_model") private var languageModel: Language.LanguageModel
    @ModuleInfo(key: "multi_modal_projector") private var multiModalProjector:
        FastVLMMultiModalProjector

    public let config: FastVLMConfiguration

    public var vocabularySize: Int { config.baseConfiguration.vocabularySize }
    public var kvHeads: [Int] { languageModel.kvHeads }

    public var loraLayers: [Module] {
        languageModel.model.layers
    }

    public init(_ config: FastVLMConfiguration) {
        self.config = config
        self._visionModel.wrappedValue = Vision.VisionModel()
        self._languageModel.wrappedValue = Language.LanguageModel(config.textConfiguration)
        self._multiModalProjector.wrappedValue = FastVLMMultiModalProjector(config)
    }

    private func inputEmbeddings(inputIds: MLXArray, pixelValues: MLXArray?) throws
        -> MLXArray
    {
        guard let pixelValues else {
            return languageModel.model.embedTokens(inputIds)
        }

        // Get the input embeddings from the language model
        let inputEmbeds = languageModel.model.embedTokens(inputIds)

        // Get the output hidden states from the vision model
        let imageFeaturesCoreML = try self.visionModel(pixelValues)
        let imageFeatures = multiModalProjector(imageFeaturesCoreML)

        // Insert special image tokens in the input_ids
        return mergeInputIdsWithImageFeatures(
            inputIds: inputIds, inputEmbeds: inputEmbeds, imageFeatures: imageFeatures)
    }

    private func mergeInputIdsWithImageFeatures(
        inputIds: MLXArray, inputEmbeds: MLXArray, imageFeatures: MLXArray
    ) -> MLXArray {
        let imageTokenIndex = config.baseConfiguration.imageTokenId

        var imageIndices = [Int]()
        for (i, v) in inputIds.asArray(Int.self).enumerated() {
            if v == imageTokenIndex {
                imageIndices.append(i)
            }
        }

        inputEmbeds[0..., MLXArray(imageIndices), 0...] = imageFeatures
        return inputEmbeds
    }

    public func prepare(_ input: LMInput, cache: [any KVCache], windowSize: Int?) throws
        -> PrepareResult
    {
        let dtype = DType.float32
        let pixels = input.image?.pixels.asType(dtype)

        let inputEmbeddings = try self.inputEmbeddings(
            inputIds: input.text.tokens, pixelValues: pixels)

        let result = languageModel(nil, cache: cache, inputEmbedding: inputEmbeddings)

        return .logits(result)
    }

    public func callAsFunction(_ inputs: MLXArray, cache: [any KVCache]?) -> MLXArray {
        languageModel(inputs, cache: cache).logits
    }

    public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
        // Warm-load (and, if needed, compile) the CoreML vision encoder while
        // the weights load so the first describe call does not pay for it.
        _ = try? visionModel.model.load()

        return weights
    }
}

// MARK: - Configuration

/// Configuration for ``FastVLM``
public struct FastVLMConfiguration: Codable, Sendable {

    public struct VisionConfiguration: Codable, Sendable {
        public let hiddenSize: Int

        enum CodingKeys: String, CodingKey {
            case hiddenSize = "mm_hidden_size"
        }
    }

    public struct TextConfiguration: Codable, Sendable {
        public let modelType: String
        public let hiddenSize: Int
        public let hiddenLayers: Int
        public let intermediateSize: Int
        public let attentionHeads: Int
        private let _rmsNormEps: Float?
        public var rmsNormEps: Float { _rmsNormEps ?? 1e-6 }
        public let vocabularySize: Int
        public let kvHeads: Int
        private let _maxPositionEmbeddings: Int?
        public var maxpPositionEmbeddings: Int { _maxPositionEmbeddings ?? 32768 }
        private let _ropeTheta: Float?
        public var ropeTheta: Float { _ropeTheta ?? 1_000_000 }
        private let _ropeTraditional: Bool?
        public var ropeTraditional: Bool { _ropeTraditional ?? false }
        private let _tieWordEmbeddings: Bool?
        public var tieWordEmbeddings: Bool { _tieWordEmbeddings ?? true }

        enum CodingKeys: String, CodingKey {
            case modelType = "model_type"
            case hiddenSize = "hidden_size"
            case hiddenLayers = "num_hidden_layers"
            case intermediateSize = "intermediate_size"
            case attentionHeads = "num_attention_heads"
            case _rmsNormEps = "rms_norm_eps"
            case vocabularySize = "vocab_size"
            case kvHeads = "num_key_value_heads"
            case _maxPositionEmbeddings = "max_position_embeddings"
            case _ropeTheta = "rope_theta"
            case _ropeTraditional = "rope_traditional"
            case _tieWordEmbeddings = "tie_word_embeddings"
        }
    }

    public struct BaseConfiguration: Codable, Sendable {
        public let modelType: String
        public let vocabularySize: Int
        public let imageTokenId: Int
        public let hiddenSize: Int

        enum CodingKeys: String, CodingKey {
            case modelType = "model_type"
            case vocabularySize = "vocab_size"
            case imageTokenId = "image_token_index"
            case hiddenSize = "hidden_size"
        }
    }

    public let visionConfiguration: VisionConfiguration
    public let textConfiguration: TextConfiguration
    public let baseConfiguration: BaseConfiguration

    public init(from decoder: any Swift.Decoder) throws {
        // these are overlaid in the top level
        self.visionConfiguration = try VisionConfiguration(from: decoder)
        self.textConfiguration = try TextConfiguration(from: decoder)
        self.baseConfiguration = try BaseConfiguration(from: decoder)
    }
}

/// Configuration for ``FastVLMProcessor``
public struct FastVLMPreProcessorConfiguration: Codable, Sendable {

    public struct CropSize: Codable, Sendable {
        let width: Int
        let height: Int

        var size: CGSize { .init(width: CGFloat(width), height: CGFloat(height)) }
    }

    public struct Size: Codable, Sendable {
        let shortestEdge: Int

        enum CodingKeys: String, CodingKey {
            case shortestEdge = "shortest_edge"
        }
    }

    public var imageMean: [CGFloat]
    public var imageStd: [CGFloat]
    public var size: Size
    public var cropSize: CropSize

    public var imageMeanTuple: (CGFloat, CGFloat, CGFloat) {
        (imageMean[0], imageMean[1], imageMean[2])
    }
    public var imageStdTuple: (CGFloat, CGFloat, CGFloat) {
        (imageStd[0], imageStd[1], imageStd[2])
    }

    enum CodingKeys: String, CodingKey {
        case imageMean = "image_mean"
        case imageStd = "image_std"
        case size
        case cropSize = "crop_size"
    }
}

public struct FastVLMProcessorConfiguration: Codable, Sendable {

    public enum Strategy: Codable, Sendable {
        case `default`
    }

    public var imageToken = "<image>"
    public var numAdditionalImageTokens = 0
    public var patchSize = 64
    public var visionFeatureSelectStrategy: Strategy?

}
