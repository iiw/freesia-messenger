import Foundation
import PDFKit
import AppKit
// pdfpages <file.pdf> <dir>: every page as <dir>/p<N>.png, white under it
let args = CommandLine.arguments
let doc = PDFDocument(url: URL(fileURLWithPath: args[1]))!
for i in 0..<doc.pageCount {
  let page = doc.page(at: i)!
  let thumb = page.thumbnail(of: NSSize(width: 800, height: 1132), for: .mediaBox)
  let img = NSImage(size: thumb.size)
  img.lockFocus()
  NSColor.white.setFill()
  NSRect(origin: .zero, size: thumb.size).fill()
  thumb.draw(at: .zero, from: .zero, operation: .sourceOver, fraction: 1)
  img.unlockFocus()
  let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
  try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "\(args[2])/p\(i + 1).png"))
}
print(doc.pageCount)
