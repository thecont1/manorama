import Foundation
import Vision

// Fixed size RGB frames over pipes, no filenames, no temporary image files.
@main struct VisionPipe {
    static func main() throws {
        let n = 512, input = FileHandle.standardInput
        var previous: VNFeaturePrintObservation?
        while true {
            var frame = Data()
            while frame.count < n*n*3 {
                guard let part = try input.read(upToCount: n*n*3-frame.count) else { return }
                frame.append(part)
            }
            try autoreleasepool {
                let image = CGImage(width: n, height: n, bitsPerComponent: 8, bitsPerPixel: 24,
                    bytesPerRow: n*3, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                    bitmapInfo: [], provider: CGDataProvider(data: frame as CFData)!,
                    decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
                let request = VNGenerateImageFeaturePrintRequest()
                request.revision = VNGenerateImageFeaturePrintRequestRevision2
                request.imageCropAndScaleOption = .scaleFit
                try VNImageRequestHandler(cgImage: image).perform([request])
                guard let result = request.results?.first as? VNFeaturePrintObservation,
                      result.elementType == .float, result.elementCount == 768 else {
                    throw CocoaError(.coderInvalidValue)
                }
                if let previous {
                    var measured: Float = 0
                    try result.computeDistance(&measured, to: previous)
                    let a = result.data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
                    let b = previous.data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
                    var sum: Float = 0
                    for i in a.indices { let d = a[i] - b[i]; sum += d*d }
                    guard abs(sum.squareRoot() - measured) < 0.001 else {
                        throw CocoaError(.coderInvalidValue)
                    }
                }
                previous = result
                FileHandle.standardOutput.write(result.data)
            }
        }
    }
}
