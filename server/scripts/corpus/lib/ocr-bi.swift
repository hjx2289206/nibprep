import Foundation
import PDFKit
import Vision
import AppKit
let args = CommandLine.arguments
guard args.count >= 4, let doc = PDFDocument(url: URL(fileURLWithPath: args[1])) else { exit(2) }
let start = Int(args[3])!
let end = args.count > 4 ? Int(args[4])! : doc.pageCount
var out = ""
for i in (start-1)..<min(end, doc.pageCount) {
  guard let page = doc.page(at: i) else { continue }
  let box = page.bounds(for: .mediaBox)
  let scale: CGFloat = 2.4
  let w = Int(box.width * scale), h = Int(box.height * scale)
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  NSColor.white.setFill(); NSRect(x: 0, y: 0, width: w, height: h).fill()
  let ctx = NSGraphicsContext.current!.cgContext
  ctx.scaleBy(x: scale, y: scale)
  page.draw(with: .mediaBox, to: ctx)
  NSGraphicsContext.restoreGraphicsState()
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.recognitionLanguages = ["zh-Hans", "en-US"]
  req.usesLanguageCorrection = true
  try VNImageRequestHandler(cgImage: rep.cgImage!, options: [:]).perform([req])
  out += "\n===== PAGE \(i+1) =====\n"
  for obs in (req.results ?? []) {
    if let c = obs.topCandidates(1).first { out += c.string + "\n" }
  }
}
try out.write(toFile: args[2], atomically: true, encoding: .utf8)
print("done")
