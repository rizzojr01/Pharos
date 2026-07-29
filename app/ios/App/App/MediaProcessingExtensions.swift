//
// For licensing see accompanying LICENSE file.
// Copyright (C) 2025 Apple Inc. All Rights Reserved.
//
// Vendored from apple/ml-fastvlm (app/FastVLM/MediaProcessingExtensions.swift).
// Ported to mlx-swift-lm 3.31.4: the upstream copies of `apply`,
// `centerCrop`, `fitIn`, `resampleBicubic`, and `rectSmallerOrEqual` are now
// provided by `MediaProcessing` in MLXVLM and were removed here. Only the
// planar `[1, C, H, W]` conversion required by the CoreML vision encoder
// remains.
//

import Accelerate
import CoreImage
import MLX

/// Additions to MediaProcessing -- not currently present in mlx-libraries
enum MediaProcessingExtensions {

    static let context = CIContext()

    /// Convert the CIImage into a planar 3 channel MLXArray `[1, C, H, W]`.
    ///
    /// This physically moves the channels into a planar configuration -- this is
    /// required for feeding into the CoreML model and is faster to use
    /// dedicated functions than transforming into contiguous memory
    /// on readout.
    static public func asPlanarMLXArray(_ image: CIImage, colorSpace: CGColorSpace? = nil)
        -> MLXArray
    {
        let size = image.extent.size
        let w = Int(size.width.rounded())
        let h = Int(size.height.rounded())

        // probably not strictly necessary, but this is what happens in
        // e.g. image_processing_siglip in transformers (float32)
        let format = CIFormat.RGBAf
        let componentsPerPixel = 4
        let bytesPerComponent: Int = MemoryLayout<Float32>.size
        let bytesPerPixel = componentsPerPixel * bytesPerComponent
        let bytesPerRow = w * bytesPerPixel

        var data = Data(count: w * h * bytesPerPixel)
        var planarData = Data(count: 3 * w * h * bytesPerComponent)
        data.withUnsafeMutableBytes { ptr in
            context.render(
                image, toBitmap: ptr.baseAddress!, rowBytes: bytesPerRow, bounds: image.extent,
                format: format, colorSpace: colorSpace)
            context.clearCaches()

            let vh = vImagePixelCount(h)
            let vw = vImagePixelCount(w)

            // convert from RGBAf -> RGBf in place
            let rgbBytesPerRow = w * 3 * bytesPerComponent
            var rgbaSrc = vImage_Buffer(
                data: ptr.baseAddress!, height: vh, width: vw, rowBytes: bytesPerRow)
            var rgbDest = vImage_Buffer(
                data: ptr.baseAddress!, height: vh, width: vw, rowBytes: rgbBytesPerRow)

            vImageConvert_RGBAFFFFtoRGBFFF(&rgbaSrc, &rgbDest, vImage_Flags(kvImageNoFlags))

            // and convert to planar data in a second buffer
            planarData.withUnsafeMutableBytes { planarPtr in
                let planeBytesPerRow = w * bytesPerComponent

                var rDest = vImage_Buffer(
                    data: planarPtr.baseAddress!.advanced(by: 0 * planeBytesPerRow * h), height: vh,
                    width: vw, rowBytes: planeBytesPerRow)
                var gDest = vImage_Buffer(
                    data: planarPtr.baseAddress!.advanced(by: 1 * planeBytesPerRow * h), height: vh,
                    width: vw, rowBytes: planeBytesPerRow)
                var bDest = vImage_Buffer(
                    data: planarPtr.baseAddress!.advanced(by: 2 * planeBytesPerRow * h), height: vh,
                    width: vw, rowBytes: planeBytesPerRow)

                vImageConvert_RGBFFFtoPlanarF(
                    &rgbDest, &rDest, &gDest, &bDest, vImage_Flags(kvImageNoFlags))
            }
        }

        return MLXArray(planarData, [1, 3, h, w], type: Float32.self)
    }

}
