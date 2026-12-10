// What macOS's own PDF reader (PDFKit: Preview, Safari, WKWebView) makes of a PDF's words.
//
//   swift pdf_words.swift text  <file.pdf>            the text a reader copies, page by page (JSON)
//   swift pdf_words.swift find  <file.pdf> <word>...  how many times each word is found (JSON)
//   swift pdf_words.swift select <file.pdf> x y w h   what a drag over that rectangle of page 1 selects
//   swift pdf_words.swift sizes <file.pdf>            each character and its box (JSON)
//   swift pdf_words.swift same  <a.pdf> <b.pdf>       whether the two render to the same pixels
//
// The PDFs come from the Rust tests (`VELM_PDF_WORDS_OUT`, see `docs/embed/va.md`, How to test).
// Compiled once, it is quicker: `swiftc -O pdf_words.swift -o pdfwords`.
import Foundation
import PDFKit
import CoreGraphics

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(2)
}

func open(_ path: String) -> PDFDocument {
    guard let document = PDFDocument(url: URL(fileURLWithPath: path)) else { fail("cannot open \(path)") }
    return document
}

func emit(_ value: Any) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
    print(String(data: data, encoding: .utf8)!)
}

/// A page drawn at `scale` into opaque white RGBA.
func render(_ page: PDFPage, scale: CGFloat) -> (Int, Int, [UInt8]) {
    let box = page.bounds(for: .mediaBox)
    let width = Int((box.width * scale).rounded(.up)), height = Int((box.height * scale).rounded(.up))
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    pixels.withUnsafeMutableBytes { raw in
        let context = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                bytesPerRow: width * 4, space: space,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.scaleBy(x: scale, y: scale)
        context.translateBy(x: -box.minX, y: -box.minY)
        page.draw(with: .mediaBox, to: context)
    }
    return (width, height, pixels)
}

let arguments = CommandLine.arguments
guard arguments.count >= 3 else { fail("usage: text|find|sizes|same <file.pdf> …") }
switch arguments[1] {
case "text":
    let document = open(arguments[2])
    var pages: [[String: Any]] = []
    for index in 0..<document.pageCount {
        let page = document.page(at: index)!
        pages.append(["string": page.string ?? ""])
    }
    emit(["pages": pages, "string": document.string ?? ""])
case "find":
    let document = open(arguments[2])
    var found: [String: Any] = [:]
    for word in arguments.dropFirst(3) {
        // Each match: its page, and the box a selection of it is drawn in.
        found[word] = document.findString(word, withOptions: []).map { selection -> [String: Any] in
            let page = selection.pages.first!
            let box = selection.bounds(for: page)
            return ["page": document.index(for: page) + 1, "x": box.minX, "y": box.minY, "w": box.width, "h": box.height,
                    "string": selection.string ?? ""]
        }
    }
    emit(found)
case "select":
    // The words a drag over a rectangle of page 1 selects: select <file.pdf> x y w h.
    let document = open(arguments[2])
    let numbers = arguments.dropFirst(3).compactMap { Double($0) }
    guard numbers.count == 4 else { fail("usage: select <file.pdf> x y w h") }
    let page = document.page(at: 0)!
    let selection = page.selection(for: CGRect(x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3]))
    emit(["string": selection?.string ?? ""])
case "sizes":
    let document = open(arguments[2])
    var pages: [[[String: Any]]] = []
    for index in 0..<document.pageCount {
        let page = document.page(at: index)!
        let text = (page.string ?? "") as NSString
        var characters: [[String: Any]] = []
        for at in 0..<page.numberOfCharacters {
            let bounds = page.characterBounds(at: at)
            // A UTF-16 unit: half an emoji is not a string JSON can hold.
            let unit = at < text.length ? Int(text.character(at: at)) : -1
            characters.append(["unit": unit, "x": bounds.minX, "y": bounds.minY, "w": bounds.width, "h": bounds.height])
        }
        pages.append(characters)
    }
    emit(pages)
case "same":
    guard arguments.count >= 4 else { fail("usage: same <a.pdf> <b.pdf>") }
    let (a, b) = (open(arguments[2]), open(arguments[3]))
    guard a.pageCount == b.pageCount else { fail("\(a.pageCount) pages against \(b.pageCount)") }
    var differing = 0, total = 0, ink = 0
    for index in 0..<a.pageCount {
        let (wa, ha, pa) = render(a.page(at: index)!, scale: 4)
        let (wb, hb, pb) = render(b.page(at: index)!, scale: 4)
        guard wa == wb && ha == hb else { fail("page \(index + 1): \(wa)x\(ha) against \(wb)x\(hb)") }
        total += wa * ha
        for pixel in 0..<(wa * ha) {
            if pa[pixel * 4..<pixel * 4 + 4] != pb[pixel * 4..<pixel * 4 + 4] { differing += 1 }
            if pa[pixel * 4] < 128 || pa[pixel * 4 + 1] < 128 || pa[pixel * 4 + 2] < 128 { ink += 1 }
        }
    }
    emit(["pixels": total, "differing": differing, "dark": ink])
default:
    fail("unknown command \(arguments[1])")
}
