// Draws the picture behind the icons in the installer disk image (macOS only).
// Run: swift scripts/make-dmg-background.swift <output.png>
// 660 x 420 points, written at 2x so it is sharp on Retina screens.
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "background.png"
// The visible window is 660 x 420 points (anchored top-left). The picture is drawn much larger than that,
// so enlarging the window shows more of the same gradient instead of white.
let W: CGFloat = 660, H: CGFloat = 420
let CW: CGFloat = 1400, CH: CGFloat = 1000

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
  NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: a)
}

let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(CW * 2), pixelsHigh: Int(CH * 2), bitsPerSample: 8, samplesPerPixel: 4,
                           hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
rep.size = NSSize(width: CW, height: CH) // 144 dpi
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

NSGradient(starting: rgb(0x2a2670), ending: rgb(0x100e30))!.draw(in: NSRect(x: 0, y: 0, width: CW, height: CH), angle: -90)
// everything below is positioned inside the 660 x 420 window area at the top-left of the picture
let shift = NSAffineTransform()
shift.translateX(by: 0, yBy: CH - H)
shift.concat()

func text(_ s: String, _ x: CGFloat, _ y: CGFloat, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor, center: Bool = false) {
  let para = NSMutableParagraphStyle()
  para.alignment = center ? .center : .left
  let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: size, weight: weight), .foregroundColor: color, .paragraphStyle: para]
  let str = NSAttributedString(string: s, attributes: attrs)
  if center { str.draw(in: NSRect(x: 0, y: y, width: W, height: size * 1.6)) } else { str.draw(at: NSPoint(x: x, y: y)) }
}

// Coordinates are bottom-up. Icons are centred 200 from the top (set in package-dmg.sh).
// the ScreenCue logo, to the left of the title (drawn from the repo's logo file)
if let logo = NSImage(contentsOfFile: "public/icons/screencue-logo.png") {
  let r = NSRect(x: 64, y: 344, width: 54, height: 54)
  NSGraphicsContext.saveGraphicsState()
  NSBezierPath(roundedRect: r, xRadius: 13, yRadius: 13).addClip()
  logo.draw(in: r, from: .zero, operation: .sourceOver, fraction: 1.0)
  NSGraphicsContext.restoreGraphicsState()
}
text("Install ScreenCue Prompter", 0, 352, size: 30, weight: .bold, color: rgb(0xf5f0ff), center: true)
text("Drag the app onto the Applications folder", 0, 322, size: 16, color: rgb(0xf5f0ff, 0.75), center: true)

// arrow between the two icons
let arrow = NSBezierPath()
arrow.lineWidth = 6
arrow.lineCapStyle = .round
arrow.lineJoinStyle = .round
arrow.move(to: NSPoint(x: 255, y: 220)); arrow.line(to: NSPoint(x: 405, y: 220))
arrow.move(to: NSPoint(x: 380, y: 245)); arrow.line(to: NSPoint(x: 408, y: 220)); arrow.line(to: NSPoint(x: 380, y: 195))
rgb(0xfacc15).setStroke()
arrow.stroke()

// the first-launch steps
let hint = NSRect(x: 40, y: 20, width: W - 80, height: 100)
let box = NSBezierPath(roundedRect: hint, xRadius: 14, yRadius: 14)
rgb(0xffffff, 0.08).setFill()
box.fill()
text("First time opening it", 60, 92, size: 14, weight: .semibold, color: rgb(0xfacc15))
text("If macOS can't verify the app: right-click it in Applications, choose Open, then Open.", 60, 70, size: 13, color: rgb(0xf5f0ff, 0.9))
text("Then click OK or Allow when macOS asks to let it control Chrome and accept", 60, 48, size: 13, color: rgb(0xf5f0ff, 0.9))
text("network connections. The app explains each question first.", 60, 30, size: 13, color: rgb(0xf5f0ff, 0.9))

NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
