// QA-VELM: a WKWebView driven over stdin/stdout, for testing the Velm web client the way
// Open Bot Code's Tauri shell runs it on macOS (WKWebView, wry 0.58, a custom `tauri://` scheme).
//
// Build:  swiftc -O -o qa_wkdriver qa_wkdriver.swift -framework AppKit -framework WebKit
// Run:    qa_wkdriver --root <dir> [--scheme tauri] [--size 1280x800] [--alpha 0.01]
//                     [--downloads cancel|save:<dir>] [--open-panel <file>] [--csp <header>]
//                     [--store ephemeral|persistent]
//
// `--store ephemeral` (the default) gives the web view a non-persistent website data store, so
// nothing a run stores (localStorage, caches) outlives it or reaches another run, and nothing is
// written under ~/Library. `--store persistent` is WebKit's default store, as a Tauri app has.
//
// Every line on stdin is one JSON command; every line on stdout is one JSON object:
//   {"id":1,"op":"load","url":"tauri://localhost/host.html"}      -> {"id":1,"ok":true}
//   {"id":2,"op":"eval","body":"return 1+1"}                      -> {"id":2,"ok":true,"value":2}
//     (an async function body run in the main frame, page world; its result goes through JSON)
//   {"id":3,"op":"mouse","events":[{"type":"down","x":10,"y":20},{"type":"up","x":10,"y":20}]}
//     (native NSEvents delivered to the WKWebView: trusted DOM events; x,y in view points from top-left)
//   {"id":4,"op":"key","key":"z","code":6,"mods":["cmd"]}       (native key down + up)
//   {"id":5,"op":"scroll","x":400,"y":300,"dx":0,"dy":-40}       (native scroll wheel)
//   {"id":6,"op":"snapshot","path":"/abs/file.png"}
//   {"id":7,"op":"window","alpha":1.0}
//   {"id":8,"op":"quit"}
//   {"id":9,"op":"slow","path":"/velm/tools.js","ms":300}   (answer that path late; ms 0 = normal)
// Unsolicited events: {"event":"console"|"error"|"rejection"|"csp"|"resource-error", ...} from every
// frame (an injected user script), {"event":"download-requested",...}, {"event":"download-saved",...},
// {"event":"open-panel",...}, {"event":"window-open",...}, {"event":"process-terminated"}.
//
// ⚠ The download policy copies wry 0.58.2 `src/wkwebview/navigation.rs` `navigation_policy`:
// a navigation action with `shouldPerformDownload` is CANCELLED unless the app registered a
// download handler (Tauri: `WebviewBuilder::on_download`, default none). `--downloads cancel`
// (the default) is Open Bot Code's Tauri shell today; `--downloads save:<dir>` is a shell with
// an `on_download` handler.
//
// The window is short-lived, nearly transparent (alpha 0.01) and ignores the mouse, so it does
// not get in the way of whoever is using the Mac; it never activates the app.

import AppKit
import WebKit

// MARK: - arguments

var root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
var schemeName = "tauri"
var size = NSSize(width: 1280, height: 800)
var alpha: CGFloat = 0.01
var downloadsDir: URL? = nil
var openPanelFile: URL? = nil
var cspHeader: String? = nil
var persistentStore = false
var argv = Array(CommandLine.arguments.dropFirst())
while !argv.isEmpty {
  let a = argv.removeFirst()
  func value() -> String { return argv.isEmpty ? "" : argv.removeFirst() }
  switch a {
  case "--root": root = URL(fileURLWithPath: value()).standardizedFileURL
  case "--scheme": schemeName = value()
  case "--size":
    let p = value().split(separator: "x").compactMap { Double($0) }
    if p.count == 2 { size = NSSize(width: p[0], height: p[1]) }
  case "--alpha": alpha = CGFloat(Double(value()) ?? 0.01)
  case "--downloads":
    let v = value()
    if v.hasPrefix("save:") { downloadsDir = URL(fileURLWithPath: String(v.dropFirst(5))) }
  case "--open-panel": openPanelFile = URL(fileURLWithPath: value())
  case "--csp": cspHeader = value()
  case "--store": persistentStore = value() == "persistent"
  default: FileHandle.standardError.write("qa_wkdriver: unknown argument \(a)\n".data(using: .utf8)!)
  }
}

// MARK: - output

let outLock = NSLock()
func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
  outLock.lock()
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  outLock.unlock()
}
/// A response whose value is already JSON text (from the page's JSON.stringify).
func emitRaw(id: Any, json: String) {
  let idText = (try? JSONSerialization.data(withJSONObject: [id], options: [])).flatMap { String(data: $0, encoding: .utf8) } ?? "[null]"
  let line = "{\"id\":\(idText.dropFirst().dropLast()),\"ok\":true,\"value\":\(json)}\n"
  outLock.lock()
  FileHandle.standardOutput.write(line.data(using: .utf8)!)
  outLock.unlock()
}

// MARK: - the custom scheme (Tauri's `tauri://localhost`)

let mimeTypes: [String: String] = [
  "html": "text/html", "js": "text/javascript", "mjs": "text/javascript", "css": "text/css",
  "wasm": "application/wasm", "woff2": "font/woff2", "json": "application/json",
  "txt": "text/plain", "svg": "image/svg+xml", "png": "image/png", "ico": "image/x-icon",
]

/// Paths the scheme handler answers late (`{"op":"slow","path":"/velm/tools.js","ms":300}`), to
/// stand in for a slower machine or a cold cache. Main thread only.
var slowPaths: [String: Int] = [:]
/// Tasks WebKit has stopped: answering one of those raises, so a late answer checks first.
var stoppedTasks = Set<ObjectIdentifier>()

final class SchemeHandler: NSObject, WKURLSchemeHandler {
  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    if let url = task.request.url, let ms = slowPaths[url.path], ms > 0 {
      let key = ObjectIdentifier(task)
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ms)) {
        if stoppedTasks.remove(key) != nil { return }
        self.answer(task)
      }
      return
    }
    answer(task)
  }
  func answer(_ task: WKURLSchemeTask) {
    guard let url = task.request.url else { return }
    var path = url.path
    if path.isEmpty || path == "/" { path = "/index.html" }
    let file = root.appendingPathComponent(String(path.dropFirst())).standardizedFileURL
    let inside = file.path.hasPrefix(root.path + "/")
    var isDir: ObjCBool = false
    if !inside || !FileManager.default.fileExists(atPath: file.path, isDirectory: &isDir) || isDir.boolValue {
      let body = "not found".data(using: .utf8)!
      let response = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1",
                                     headerFields: ["Content-Type": "text/plain", "Content-Length": "\(body.count)"])!
      task.didReceive(response)
      task.didReceive(body)
      task.didFinish()
      emit(["event": "scheme-404", "url": url.absoluteString])
      return
    }
    let data = (try? Data(contentsOf: file)) ?? Data()
    let ext = file.pathExtension.lowercased()
    var headers: [String: String] = [
      "Content-Type": mimeTypes[ext] ?? "application/octet-stream",
      "Content-Length": "\(data.count)",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    ]
    if ext == "html", let csp = cspHeader { headers["Content-Security-Policy"] = csp }
    let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
    task.didReceive(response)
    task.didReceive(data)
    task.didFinish()
  }
  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
    if let url = task.request.url, slowPaths[url.path] != nil { stoppedTasks.insert(ObjectIdentifier(task)) }
  }
}

// MARK: - what every frame reports

let reporter = """
(() => {
  if (window.__qaReporter) return; window.__qaReporter = true;
  const post = (event, data) => { try { window.webkit.messageHandlers.qalog.postMessage(JSON.stringify(Object.assign({ event, href: String(location.href).slice(0, 300) }, data))); } catch (e) {} };
  const text = (a) => { try { if (a instanceof Error) return a.stack || String(a); if (typeof a === 'object') return JSON.stringify(a); return String(a); } catch (e) { return String(a); } };
  for (const level of ['error', 'warn']) {
    const original = console[level];
    console[level] = function (...args) { post('console', { level, text: args.map(text).join(' ').slice(0, 2000) }); return original.apply(this, args); };
  }
  addEventListener('error', (e) => {
    if (e.target && e.target !== window && e.target.tagName) { post('resource-error', { tag: e.target.tagName, src: String(e.target.src || e.target.href || '').slice(0, 300) }); return; }
    post('error', { text: String(e.message), file: e.filename, line: e.lineno, col: e.colno, stack: e.error && e.error.stack ? String(e.error.stack).slice(0, 1500) : null });
  }, true);
  addEventListener('unhandledrejection', (e) => post('rejection', { text: text(e.reason).slice(0, 2000) }));
  document.addEventListener('securitypolicyviolation', (e) => post('csp', { directive: e.violatedDirective, blocked: e.blockedURI, sample: e.sample }));
})();
"""

final class Bridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
  var pendingLoad: (Any)? = nil

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? String,
          let data = body.data(using: .utf8),
          var object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
    object["mainFrame"] = message.frameInfo.isMainFrame
    emit(object)
  }

  // Navigation: wry's policy.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
               decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if action.shouldPerformDownload {
      emit(["event": "download-requested", "url": String((action.request.url?.absoluteString ?? "").prefix(200)),
            "mainFrame": action.targetFrame?.isMainFrame ?? false,
            "policy": downloadsDir == nil ? "cancel (wry 0.58.2, no download handler)" : "download"])
      decisionHandler(downloadsDir == nil ? .cancel : .download)
      return
    }
    decisionHandler(.allow)
  }
  func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
               decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    if !response.canShowMIMEType {
      emit(["event": "download-requested", "url": response.response.url?.absoluteString ?? "", "byResponse": true])
      decisionHandler(downloadsDir == nil ? .allow : .download)
      return
    }
    decisionHandler(.allow)
  }
  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
  func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                completionHandler: @escaping (URL?) -> Void) {
    guard let dir = downloadsDir else { completionHandler(nil); return }
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var target = dir.appendingPathComponent(suggestedFilename)
    var n = 1
    while FileManager.default.fileExists(atPath: target.path) {
      target = dir.appendingPathComponent("\(n)-\(suggestedFilename)"); n += 1
    }
    emit(["event": "download-started", "name": suggestedFilename, "path": target.path])
    completionHandler(target)
  }
  func downloadDidFinish(_ download: WKDownload) {
    emit(["event": "download-saved", "url": String((download.originalRequest?.url?.absoluteString ?? "").prefix(200))])
  }
  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    emit(["event": "download-failed", "error": "\(error)"])
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    if let id = pendingLoad { pendingLoad = nil; emit(["id": id, "ok": true]) }
  }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    if let id = pendingLoad { pendingLoad = nil; emit(["id": id, "ok": false, "error": "\(error)"]) }
  }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    if let id = pendingLoad { pendingLoad = nil; emit(["id": id, "ok": false, "error": "\(error)"]) }
  }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    emit(["event": "process-terminated"])
  }

  // UI: what wry 0.58.2 implements (open panel, new window) and nothing else.
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
               initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    emit(["event": "open-panel", "multiple": parameters.allowsMultipleSelection, "answered": openPanelFile?.path ?? NSNull()])
    completionHandler(openPanelFile.map { [$0] })
  }
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
               for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    emit(["event": "window-open", "url": action.request.url?.absoluteString ?? ""])
    return nil
  }
}

// MARK: - the window

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let bridge = Bridge()

let config = WKWebViewConfiguration()
if !persistentStore { config.websiteDataStore = WKWebsiteDataStore.nonPersistent() }
config.setURLSchemeHandler(SchemeHandler(), forURLScheme: schemeName)
config.userContentController.add(bridge, name: "qalog")
config.userContentController.addUserScript(WKUserScript(source: reporter, injectionTime: .atDocumentStart, forMainFrameOnly: false))
config.preferences.setValue(true, forKey: "developerExtrasEnabled")
config.preferences.setValue(true, forKey: "fullScreenEnabled")

let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1920, height: 1080)
let frame = NSRect(x: screen.maxX - size.width, y: screen.minY, width: size.width, height: size.height)
let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
window.isReleasedWhenClosed = false
window.alphaValue = alpha
window.ignoresMouseEvents = true
window.hasShadow = false
window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
let webView = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: config)
webView.navigationDelegate = bridge
webView.uiDelegate = bridge
if #available(macOS 13.3, *) { webView.isInspectable = true }
window.contentView = webView
window.orderFrontRegardless()
window.makeFirstResponder(webView)
emit(["event": "started", "scheme": schemeName, "root": root.path, "width": size.width, "height": size.height,
      "scale": window.backingScaleFactor, "pid": ProcessInfo.processInfo.processIdentifier])

// MARK: - native input

func windowPoint(_ x: Double, _ y: Double) -> NSPoint {
  // view points from the top-left -> window coordinates from the bottom-left
  return NSPoint(x: x, y: Double(webView.bounds.height) - y)
}
func modifierFlags(_ mods: [String]) -> NSEvent.ModifierFlags {
  var flags: NSEvent.ModifierFlags = []
  for m in mods {
    switch m {
    case "cmd", "meta": flags.insert(.command)
    case "shift": flags.insert(.shift)
    case "alt", "option": flags.insert(.option)
    case "ctrl", "control": flags.insert(.control)
    default: break
    }
  }
  return flags
}

func mouse(_ events: [[String: Any]]) {
  for e in events {
    let type = e["type"] as? String ?? "move"
    let x = (e["x"] as? Double) ?? 0, y = (e["y"] as? Double) ?? 0
    let right = (e["button"] as? String) == "right"
    let kind: NSEvent.EventType
    switch (type, right) {
    case ("down", false): kind = .leftMouseDown
    case ("up", false): kind = .leftMouseUp
    case ("drag", false): kind = .leftMouseDragged
    case ("down", true): kind = .rightMouseDown
    case ("up", true): kind = .rightMouseUp
    case ("drag", true): kind = .rightMouseDragged
    default: kind = .mouseMoved
    }
    guard let event = NSEvent.mouseEvent(with: kind, location: windowPoint(x, y),
                                         modifierFlags: modifierFlags(e["mods"] as? [String] ?? []),
                                         timestamp: ProcessInfo.processInfo.systemUptime,
                                         windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                         clickCount: (e["clicks"] as? Int) ?? 1,
                                         pressure: (kind == .leftMouseUp || kind == .rightMouseUp || kind == .mouseMoved) ? 0 : 1) else { continue }
    switch kind {
    case .leftMouseDown: webView.mouseDown(with: event)
    case .leftMouseUp: webView.mouseUp(with: event)
    case .leftMouseDragged: webView.mouseDragged(with: event)
    case .rightMouseDown: webView.rightMouseDown(with: event)
    case .rightMouseUp: webView.rightMouseUp(with: event)
    case .rightMouseDragged: webView.rightMouseDragged(with: event)
    default: webView.mouseMoved(with: event)
    }
  }
}

func key(_ c: [String: Any]) {
  let chars = c["key"] as? String ?? ""
  let code = UInt16((c["code"] as? Int) ?? 0)
  let flags = modifierFlags(c["mods"] as? [String] ?? [])
  for kind in [NSEvent.EventType.keyDown, .keyUp] {
    guard let event = NSEvent.keyEvent(with: kind, location: .zero, modifierFlags: flags,
                                       timestamp: ProcessInfo.processInfo.systemUptime,
                                       windowNumber: window.windowNumber, context: nil,
                                       characters: chars, charactersIgnoringModifiers: chars.lowercased(),
                                       isARepeat: false, keyCode: code) else { continue }
    if kind == .keyDown {
      // AppKit's own order: a chord is offered as a key equivalent first, and only when nobody
      // takes it is it sent to the first responder as an ordinary key down.
      if flags.contains(.command) && webView.performKeyEquivalent(with: event) {
        emit(["event": "key-equivalent-taken", "key": chars])
      } else {
        webView.keyDown(with: event)
      }
    } else { webView.keyUp(with: event) }
  }
}

func scroll(_ c: [String: Any]) {
  let x = (c["x"] as? Double) ?? 0, y = (c["y"] as? Double) ?? 0
  let dx = Int32((c["dx"] as? Double) ?? 0), dy = Int32((c["dy"] as? Double) ?? 0)
  guard let cg = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else { return }
  let p = window.convertPoint(toScreen: windowPoint(x, y))
  let mainHeight = NSScreen.screens.first?.frame.height ?? 0
  cg.location = CGPoint(x: p.x, y: mainHeight - p.y)
  cg.flags = CGEventFlags(rawValue: UInt64(modifierFlags(c["mods"] as? [String] ?? []).rawValue))
  if let event = NSEvent(cgEvent: cg) { webView.scrollWheel(with: event) }
}

// MARK: - commands

func runCommand(_ c: [String: Any]) {
  let id = c["id"] ?? NSNull()
  switch c["op"] as? String ?? "" {
  case "load":
    guard let text = c["url"] as? String, let url = URL(string: text) else { emit(["id": id, "ok": false, "error": "bad url"]); return }
    bridge.pendingLoad = id
    webView.load(URLRequest(url: url))
  case "reload":
    bridge.pendingLoad = id
    webView.reload()
  case "eval":
    let body = c["body"] as? String ?? ""
    let wrapped = "const __qa = await (async () => {\n\(body)\n})();\nreturn JSON.stringify(__qa === undefined ? null : __qa);"
    webView.callAsyncJavaScript(wrapped, arguments: [:], in: nil, in: .page) { result in
      switch result {
      case .success(let value):
        if let text = value as? String { emitRaw(id: id, json: text) } else { emit(["id": id, "ok": true, "value": NSNull()]) }
      case .failure(let error):
        let ns = error as NSError
        let message = (ns.userInfo["WKJavaScriptExceptionMessage"] as? String) ?? ns.localizedDescription
        emit(["id": id, "ok": false, "error": message,
              "line": ns.userInfo["WKJavaScriptExceptionLineNumber"] ?? NSNull()])
      }
    }
  case "mouse":
    // `every` (ms): space the events out as a hand would. Sent back to back, WebKit coalesces
    // the drags of one run-loop turn into the last one, and a pen stroke keeps two points.
    let events = c["events"] as? [[String: Any]] ?? []
    let every = (c["every"] as? Double) ?? 0
    if every <= 0 || events.count < 2 {
      mouse(events)
      emit(["id": id, "ok": true])
    } else {
      for (index, event) in events.enumerated() {
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(Int(every * Double(index)))) {
          mouse([event])
          if index == events.count - 1 { emit(["id": id, "ok": true]) }
        }
      }
    }
  case "key":
    key(c)
    emit(["id": id, "ok": true])
  case "scroll":
    scroll(c)
    emit(["id": id, "ok": true])
  case "snapshot":
    let path = c["path"] as? String ?? "/dev/null"
    webView.takeSnapshot(with: nil) { image, error in
      guard let image = image, let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
            let png = rep.representation(using: .png, properties: [:]) else {
        emit(["id": id, "ok": false, "error": "\(String(describing: error))"]); return
      }
      do { try png.write(to: URL(fileURLWithPath: path)); emit(["id": id, "ok": true, "path": path]) }
      catch { emit(["id": id, "ok": false, "error": "\(error)"]) }
    }
  case "window":
    if let a = c["alpha"] as? Double { window.alphaValue = CGFloat(a) }
    emit(["id": id, "ok": true, "occlusionVisible": window.occlusionState.contains(.visible)])
  case "slow":
    let path = (c["path"] as? String) ?? ""
    let ms = (c["ms"] as? Int) ?? 0
    if ms > 0 { slowPaths[path] = ms } else { slowPaths.removeValue(forKey: path) }
    emit(["id": id, "ok": true])
  case "pid":
    // The WebContent process (for its memory); WebKit's SPI, read by key, test use only.
    let pid = (webView.value(forKey: "_webProcessIdentifier") as? Int) ?? 0
    emit(["id": id, "ok": true, "value": pid])
  case "drag":
    // A native drop from another app: WKWebView as the NSDraggingDestination, the data on a
    // private, uniquely named pasteboard (never the general clipboard, never the shared drag
    // pasteboard). Phases: "enter" (writes the pasteboard), "update", "perform", "end".
    let phase = c["phase"] as? String ?? ""
    if phase == "enter" {
      let types = c["types"] as? [String: String] ?? [:]
      let board = NSPasteboard(name: NSPasteboard.Name("velm-qa-drag-\(UUID().uuidString)"))
      board.clearContents()
      board.declareTypes(types.keys.map { NSPasteboard.PasteboardType($0) }, owner: nil)
      for (type, text) in types { board.setString(text, forType: NSPasteboard.PasteboardType(type)) }
      dragInfo = QADraggingInfo(pasteboard: board, at: windowPoint((c["x"] as? Double) ?? 0, (c["y"] as? Double) ?? 0))
    }
    guard let info = dragInfo else { emit(["id": id, "ok": false, "error": "no drag"]); return }
    var answer: [String: Any] = ["id": id, "ok": true, "phase": phase]
    switch phase {
    case "enter": answer["operation"] = webView.draggingEntered(info).rawValue
    case "update": answer["operation"] = webView.draggingUpdated(info).rawValue
    case "perform":
      answer["prepared"] = webView.prepareForDragOperation(info)
      answer["performed"] = webView.performDragOperation(info)
      webView.concludeDragOperation(info)
    case "end":
      info.draggingPasteboard.releaseGlobally()
      dragInfo = nil
    default: answer = ["id": id, "ok": false, "error": "bad phase"]
    }
    emit(answer)
  case "quit":
    emit(["id": id, "ok": true])
    exit(0)
  default:
    emit(["id": id, "ok": false, "error": "unknown op"])
  }
}

/// The drag a test hands to the web view: what AppKit would pass for a drop from another app.
final class QADraggingInfo: NSObject, NSDraggingInfo {
  let board: NSPasteboard
  let point: NSPoint
  init(pasteboard: NSPasteboard, at point: NSPoint) { self.board = pasteboard; self.point = point }
  var draggingDestinationWindow: NSWindow? { window }
  var draggingSourceOperationMask: NSDragOperation { [.copy, .generic] }
  var draggingLocation: NSPoint { point }
  var draggedImageLocation: NSPoint { point }
  var draggedImage: NSImage? { nil }
  var draggingPasteboard: NSPasteboard { board }
  var draggingSource: Any? { nil }
  var draggingSequenceNumber: Int { 4242 }
  func slideDraggedImage(to screenPoint: NSPoint) {}
  override func namesOfPromisedFilesDropped(atDestination dropDestination: URL) -> [String]? { nil }
  var draggingFormation: NSDraggingFormation = .default
  var animatesToDestination: Bool = false
  var numberOfValidItemsForDrop: Int = 1
  func enumerateDraggingItems(options enumOpts: NSDraggingItemEnumerationOptions = [], for view: NSView?, classes classArray: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any] = [:], using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {}
  var springLoadingHighlight: NSSpringLoadingHighlight { .none }
  func resetSpringLoading() {}
}
var dragInfo: QADraggingInfo?

// stdin, one command per line, each handled on the main thread.
let input = FileHandle.standardInput
var buffer = Data()
input.readabilityHandler = { fh in
  let chunk = fh.availableData
  if chunk.isEmpty { DispatchQueue.main.async { exit(0) }; return }  // the test ended: so do we
  buffer.append(chunk)
  while let newline = buffer.firstIndex(of: 0x0A) {
    let line = buffer.subdata(in: buffer.startIndex..<newline)
    buffer.removeSubrange(buffer.startIndex...newline)
    guard let object = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { continue }
    DispatchQueue.main.async { runCommand(object) }
  }
}
// A hard stop, so a forgotten driver can never stay on the user's screen.
DispatchQueue.main.asyncAfter(deadline: .now() + 900) { emit(["event": "hard-timeout"]); exit(3) }
app.run()
