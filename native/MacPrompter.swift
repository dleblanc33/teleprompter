// ScreenCue Mac Prompter: a tiny native window for reading the script right under the MacBook's camera.
// It has no title bar, opens top and centre of the screen with the camera, stays on top of every app (and of
// full-screen apps), and shows the page the ScreenCue server gives it (/macprompter?room=CODE).
// Built by scripts/build-helper.sh; the server starts it (server/machelper.js) when you press "Open Mac prompter".
//
//   "ScreenCue Mac Prompter" --url http://127.0.0.1:3000/macprompter?room=ABCDE
//   optional: --check out.png   (self-check: after 3 s, save a picture of the page, print the window's place, quit)
import AppKit
import WebKit

let WIDTH: CGFloat = 340
let HEIGHT: CGFloat = 96
let SAVED_KEY = "windowOrigin"

/// Only pages on this Mac may be shown.
func isLocal(_ url: URL?) -> Bool {
  guard let url, let scheme = url.scheme, let host = url.host else { return false }
  return (scheme == "http" || scheme == "https") && (host == "127.0.0.1" || host == "localhost")
}

/// The first click on the window acts straight away (it is never the active app's window).
final class PrompterWebView: WKWebView {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// A borderless window that can still take the keyboard, and that is dragged by its content: press anywhere and
/// move more than a few points to drag it; a plain click goes to the page.
final class PrompterPanel: NSPanel {
  private var downAt: NSPoint?
  private var downOrigin = NSPoint.zero
  private var dragging = false

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }

  override func sendEvent(_ event: NSEvent) {
    switch event.type {
    case .leftMouseDown:
      downAt = NSEvent.mouseLocation
      downOrigin = frame.origin
      dragging = false
    case .leftMouseDragged:
      if let d = downAt {
        let p = NSEvent.mouseLocation
        if !dragging && hypot(p.x - d.x, p.y - d.y) > 4 { dragging = true }
        if dragging {
          setFrameOrigin(NSPoint(x: downOrigin.x + p.x - d.x, y: downOrigin.y + p.y - d.y))
          return
        }
      }
    case .leftMouseUp:
      let wasDragging = dragging
      downAt = nil
      dragging = false
      if wasDragging {
        (delegate as? AppDelegate)?.userMoved()
        return
      }
    default:
      break
    }
    super.sendEvent(event)
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  let url: URL
  let checkPath: String?
  var panel: PrompterPanel!
  var web: PrompterWebView!
  var failures = 0
  var lastWake = Date.distantPast

  init(url: URL, checkPath: String?) {
    self.url = url
    self.checkPath = checkPath
  }

  func applicationDidFinishLaunching(_ note: Notification) {
    let rect = NSRect(x: 0, y: 0, width: WIDTH, height: HEIGHT)
    panel = PrompterPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.isFloatingPanel = true
    panel.level = .statusBar // above ordinary and floating windows
    panel.hidesOnDeactivate = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.isReleasedWhenClosed = false
    panel.delegate = self

    let config = WKWebViewConfiguration()
    config.userContentController.add(self, name: "sc")
    web = PrompterWebView(frame: rect, configuration: config)
    web.navigationDelegate = self
    web.setValue(false, forKey: "drawsBackground") // no white flash before the page paints
    web.autoresizingMask = [.width, .height]

    // The bottom corners are rounded, so at the top of the screen it reads as hanging from the camera.
    let holder = NSView(frame: rect)
    holder.wantsLayer = true
    holder.layer?.backgroundColor = NSColor(srgbRed: 0.055, green: 0.059, blue: 0.071, alpha: 1).cgColor
    holder.layer?.cornerRadius = 12
    holder.layer?.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
    holder.layer?.masksToBounds = true
    holder.addSubview(web)
    // The pointer arriving over the window shows the controls, even while another app is the active one.
    holder.addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect], owner: self, userInfo: nil))
    panel.contentView = holder

    place(useSaved: true)
    panel.orderFrontRegardless()
    web.load(URLRequest(url: url))

    NotificationCenter.default.addObserver(self, selector: #selector(screensChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)

    if let checkPath {
      DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.selfCheck(checkPath) }
    }
  }

  // -- where the window sits ----------------------------------------------------------------------
  /// The screen with the camera: the Mac's built-in display when it is on, otherwise the main screen.
  func cameraScreen() -> NSScreen? {
    for s in NSScreen.screens {
      if let n = s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber, CGDisplayIsBuiltin(n.uint32Value) != 0 { return s }
    }
    return NSScreen.main ?? NSScreen.screens.first
  }

  /// Top and centre, directly below the menu bar (on a MacBook with a notch that is directly below the camera).
  func defaultOrigin() -> NSPoint {
    guard let s = cameraScreen() else { return .zero }
    let menuBar = max(s.safeAreaInsets.top, s.frame.maxY - s.visibleFrame.maxY)
    return NSPoint(x: (s.frame.midX - WIDTH / 2).rounded(), y: s.frame.maxY - menuBar - HEIGHT)
  }

  func place(useSaved: Bool) {
    var origin = defaultOrigin()
    if useSaved, let saved = UserDefaults.standard.array(forKey: SAVED_KEY) as? [Double], saved.count == 2 {
      let r = NSRect(x: saved[0], y: saved[1], width: WIDTH, height: HEIGHT)
      // only where it would be fully on a screen that is connected now
      if NSScreen.screens.contains(where: { $0.frame.contains(r) }) { origin = r.origin }
    }
    panel.setFrame(NSRect(origin: origin, size: NSSize(width: WIDTH, height: HEIGHT)), display: true)
  }

  /// The person dragged the window: remember the place for next time.
  func userMoved() {
    UserDefaults.standard.set([Double(panel.frame.origin.x), Double(panel.frame.origin.y)], forKey: SAVED_KEY)
  }

  @objc func screensChanged() {
    // a display was plugged in or removed: keep the window on a screen
    if !NSScreen.screens.contains(where: { $0.frame.contains(panel.frame) }) { place(useSaved: true) }
  }

  // -- the page ------------------------------------------------------------------------------------
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard isLocal(message.frameInfo.request.url), let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
    switch action {
    case "quit":
      NSApp.terminate(nil)
    case "recenter":
      UserDefaults.standard.removeObject(forKey: SAVED_KEY)
      place(useSaved: false)
    default:
      break
    }
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    decisionHandler(isLocal(action.request.url) ? .allow : .cancel)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    failures = 0
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    retry()
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    retry()
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    retry()
  }

  /// The server is not answering: try again for a while, then give up and go away (the server has been closed).
  func retry() {
    failures += 1
    if failures > 15 { NSApp.terminate(nil); return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.web.load(URLRequest(url: self.url)) }
  }

  func wake() {
    if Date().timeIntervalSince(lastWake) < 0.25 { return }
    lastWake = Date()
    web.evaluateJavaScript("window.mpWake && window.mpWake()", completionHandler: nil)
  }

  // (the names are pinned: a tracking area calls its owner by these exact Objective-C names)
  @objc(mouseEntered:) func mouseEntered(with event: NSEvent) { wake() }
  @objc(mouseMoved:) func mouseMoved(with event: NSEvent) { wake() }
  @objc(mouseExited:) func mouseExited(with event: NSEvent) {
    web.evaluateJavaScript("window.mpSleep && window.mpSleep()", completionHandler: nil)
  }

  // -- self-check (used when building, never in normal use) ------------------------------------------
  func selfCheck(_ path: String) {
    let s = panel.screen ?? cameraScreen()
    let f = panel.frame
    let info: [String: Any] = [
      "x": f.origin.x, "y": f.origin.y, "w": f.width, "h": f.height,
      "level": panel.level.rawValue, "visible": panel.isVisible,
      "screenW": s?.frame.width ?? 0, "screenH": s?.frame.height ?? 0, "screenX": s?.frame.origin.x ?? 0, "screenY": s?.frame.origin.y ?? 0,
      "gapFromTop": (s?.frame.maxY ?? 0) - f.maxY,
      "offCentre": f.midX - (s?.frame.midX ?? 0),
    ]
    web.takeSnapshot(with: nil) { image, _ in
      if let tiff = image?.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
        try? png.write(to: URL(fileURLWithPath: path))
      }
      if let data = try? JSONSerialization.data(withJSONObject: info, options: [.sortedKeys]), let text = String(data: data, encoding: .utf8) {
        print(text)
      }
      NSApp.terminate(nil)
    }
  }
}

func argument(_ name: String) -> String? {
  let args = CommandLine.arguments
  guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
  return args[i + 1]
}

guard let text = argument("--url"), let url = URL(string: text), isLocal(url) else {
  FileHandle.standardError.write("usage: ScreenCue Mac Prompter --url http://127.0.0.1:<port>/macprompter?room=<code>\n".data(using: .utf8)!)
  exit(2)
}
setvbuf(stdout, nil, _IOLBF, 0)
let app = NSApplication.shared
let delegate = AppDelegate(url: url, checkPath: argument("--check"))
app.delegate = delegate
app.setActivationPolicy(.accessory) // no Dock icon, no menu bar
app.run()
