import CoreGraphics
import Foundation
import ImageIO

/// Both candidate engines receive an upright local rendition. No encoder
/// is selected here, and the scorer never receives a path or a bitmap.
protocol LocalEncoder: Sendable {
  var signature: Signature { get }
  func encode(_ image: CGImage) throws -> [Float]
}

struct LocalInput: LocalExtractor {
  enum Pixels {
    case ready(CGImage)
    case cloudOnly, retry
  }
  let encoder: any LocalEncoder
  let read: @Sendable (Frame) throws -> Pixels
  var signature: Signature { encoder.signature }

  func extract(_ frame: Frame) async throws -> Extraction {
    try Task.checkCancellation()
    return try autoreleasepool {
      switch try read(frame) {
      case .cloudOnly: return .cloudOnly
      case .retry: return .retry
      case .ready(let image):
        try Task.checkCancellation()
        return .ready(try encoder.encode(image))
      }
    }
  }
}

#if os(macOS)
  extension LocalInput {
    /// The shell retains its verified lease for this call. Never accept a
    /// renderer-supplied path or reopen the file by name.
    static func desktop(_ handle: FileHandle) -> Pixels {
      var info = stat()
      guard fstat(handle.fileDescriptor, &info) == 0,
        info.st_mode & S_IFMT == S_IFREG, info.st_size > 0
      else { return .retry }
      guard info.st_blocks > 0, info.st_flags & UInt32(SF_DATALESS) == 0 else { return .cloudOnly }
      let callbacks = CGDataProviderDirectCallbacks(
        version: 0, getBytePointer: nil,
        releaseBytePointer: nil,
        getBytesAtPosition: { context, buffer, position, size in
          guard let context else { return 0 }
          let file = Unmanaged<FileHandle>.fromOpaque(context).takeUnretainedValue()
          return max(0, pread(file.fileDescriptor, buffer, size, position))
        },
        releaseInfo: { context in
          if let context { Unmanaged<FileHandle>.fromOpaque(context).release() }
        })
      var hooks = callbacks
      let opaque = Unmanaged.passRetained(handle).toOpaque()
      guard let provider = CGDataProvider(directInfo: opaque, size: info.st_size, callbacks: &hooks)
      else {
        Unmanaged<FileHandle>.fromOpaque(opaque).release()
        return .retry
      }
      let options: [CFString: Any] = [
        kCGImageSourceShouldCache: false, kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 512,
      ]
      guard let source = CGImageSourceCreateWithDataProvider(provider, options as CFDictionary),
        let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
      else { return .retry }
      return .ready(image)
    }
  }
#elseif os(iOS)
  import Photos
  import UIKit
  import CoreImage

  extension LocalInput {
    static func photoKit(_ frame: Frame) -> Pixels {
      // Run only on the preparation executor. A synchronous request keeps
      // at most one in flight and cannot be mistaken for an early preview.
      guard !Thread.isMainThread,
        let asset = PHAsset.fetchAssets(withLocalIdentifiers: [frame.id], options: nil).firstObject,
        asset.mediaType == .image, !asset.mediaSubtypes.contains(.photoScreenshot),
        !asset.isHidden
      else { return .retry }
      let options = PHImageRequestOptions()
      options.isNetworkAccessAllowed = false
      options.isSynchronous = true
      options.deliveryMode = .highQualityFormat
      options.resizeMode = .exact
      let side = min(512, max(asset.pixelWidth, asset.pixelHeight))
      guard side > 0 else { return .retry }
      var result = Pixels.retry
      PHImageManager.default().requestImage(
        for: asset, targetSize: CGSize(width: side, height: side),
        contentMode: .aspectFit, options: options
      ) { image, info in
        if image == nil && info?[PHImageResultIsInCloudKey] as? Bool == true {
          result = .cloudOnly
          return
        }
        guard info?[PHImageResultIsDegradedKey] as? Bool != true,
          info?[PHImageCancelledKey] as? Bool != true, info?[PHImageErrorKey] == nil,
          let image, let cg = image.cgImage, max(cg.width, cg.height) >= side
        else { return }
        if image.imageOrientation == .up {
          result = .ready(cg)
          return
        }
        let orientation: CGImagePropertyOrientation
        switch image.imageOrientation {
        case .up: orientation = .up
        case .upMirrored: orientation = .upMirrored
        case .down: orientation = .down
        case .downMirrored: orientation = .downMirrored
        case .left: orientation = .left
        case .leftMirrored: orientation = .leftMirrored
        case .right: orientation = .right
        case .rightMirrored: orientation = .rightMirrored
        @unknown default: return
        }
        let ci = CIImage(cgImage: cg).oriented(orientation)
        guard let upright = CIContext().createCGImage(ci, from: ci.extent) else { return }
        result = .ready(upright)
      }
      return result
    }
  }
#endif
