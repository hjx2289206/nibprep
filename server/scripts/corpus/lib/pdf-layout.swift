import Foundation
import PDFKit
let args = CommandLine.arguments
guard args.count >= 3, let doc = PDFDocument(url: URL(fileURLWithPath: args[1])) else { exit(2) }
var pages: [[String: Any]] = []
for i in 0..<doc.pageCount {
  guard let page = doc.page(at: i) else { continue }
  let box = page.bounds(for: .mediaBox)
  var lines: [[String: Any]] = []
  if let sel = page.selection(for: NSRange(location: 0, length: page.numberOfCharacters)) {
    let byLine = sel.selectionsByLine()
    for s in byLine {
      let t = (s.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      if t.isEmpty { continue }
      let r = s.bounds(for: page)
      lines.append(["text": t, "x": r.origin.x, "y": r.origin.y, "w": r.width, "h": r.height])
    }
  }
  pages.append(["page": i+1, "width": box.width, "height": box.height, "lines": lines])
}
let data = try JSONSerialization.data(withJSONObject: pages, options: [.prettyPrinted, .sortedKeys])
try data.write(to: URL(fileURLWithPath: args[2]))
print("pages=\(pages.count)")
