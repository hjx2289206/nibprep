import Foundation
import PDFKit
import AppKit

let args = CommandLine.arguments
guard args.count >= 3, let doc = PDFDocument(url: URL(fileURLWithPath: args[1])) else {
  fputs("Usage: swift render-pages.swift <pdfPath> <outDir> [scale]\n", stderr)
  exit(2)
}
let outDir = args[2]
let scale: CGFloat = args.count > 3 ? (Double(args[3]).map { CGFloat($0) } ?? 2.2) : 2.2
try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

for i in 0..<doc.pageCount {
  guard let page = doc.page(at: i) else { continue }
  let box = page.bounds(for: .mediaBox)
  let w = Int(box.width * scale)
  let h = Int(box.height * scale)
  let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: w,
    pixelsHigh: h,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
  )!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  NSColor.white.setFill()
  NSRect(x: 0, y: 0, width: w, height: h).fill()
  let ctx = NSGraphicsContext.current!.cgContext
  ctx.scaleBy(x: scale, y: scale)
  page.draw(with: .mediaBox, to: ctx)
  NSGraphicsContext.restoreGraphicsState()

  let data = rep.representation(using: .png, properties: [:])!
  let fname = String(format: "%@/p%02d.png", outDir, i + 1)
  try data.write(to: URL(fileURLWithPath: fname))
  print("p\(String(format: "%02d", i + 1)).png \(w)x\(h) \(data.count)B")
}
print("pages=\(doc.pageCount)")
