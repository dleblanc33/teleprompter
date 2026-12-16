// Draws the picture behind the icons in the installer disk image (macOS only).
// Run: swift scripts/make-dmg-background.swift <output.png>
// The window shows a 760 x 600 point area; the picture is far larger so a bigger window never shows white.
// It is LIGHT on purpose: Finder always draws icon names in black, which is unreadable on a dark picture.
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "background.png"
let W: CGFloat = 760, H: CGFloat = 600
let CW: CGFloat = 1600, CH: CGFloat = 1200

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
  NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: a)
}
let ink = rgb(0x2a2670)
let purple = rgb(0x7c3aed)

let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(CW * 2), pixelsHigh: Int(CH * 2), bitsPerSample: 8, samplesPerPixel: 4,
                           hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
rep.size = NSSize(width: CW, height: CH) // 144 dpi
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

NSGradient(starting: rgb(0xf7f3ff), ending: rgb(0xe3daf9))!.draw(in: NSRect(x: 0, y: 0, width: CW, height: CH), angle: -90)
// everything below is positioned inside the 760 x 600 window area at the top-left of the picture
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

// Coordinates are bottom-up. The two icons are centered 185 from the top, at x = 190 and 570, and the help page
// icon at (190, 360) (see package-dmg.sh). Its name is short and it sits high enough that even a name
// wrapped onto two lines stays clear of the box at the bottom.
text("Install ScreenCue Prompter", 0, H - 66, size: 32, weight: .bold, color: ink, center: true)
text("1. Drag the app onto the Applications folder", 0, H - 100, size: 18, weight: .semibold, color: ink, center: true)

// arrow between the two icons
let arrow = NSBezierPath()
arrow.lineWidth = 7
arrow.lineCapStyle = .round
arrow.lineJoinStyle = .round
let ay: CGFloat = H - 185
arrow.move(to: NSPoint(x: 295, y: ay)); arrow.line(to: NSPoint(x: 455, y: ay))
arrow.move(to: NSPoint(x: 428, y: ay + 26)); arrow.line(to: NSPoint(x: 458, y: ay)); arrow.line(to: NSPoint(x: 428, y: ay - 26))
purple.setStroke()
arrow.stroke()

// the help page, next to its icon
text("2. Opened it and macOS blocked it?", 300, H - 347, size: 18, weight: .semibold, color: ink)
text("Double-click the page on the left. It has a button that opens", 300, H - 373, size: 14, color: ink.withAlphaComponent(0.8))
text("Privacy & Security, and a Terminal command that avoids the block.", 300, H - 393, size: 14, color: ink.withAlphaComponent(0.8))

// what to expect
let hint = NSRect(x: 40, y: 22, width: W - 80, height: 104)
let box = NSBezierPath(roundedRect: hint, xRadius: 14, yRadius: 14)
ink.withAlphaComponent(0.08).setFill()
box.fill()
text("First time opening it", 62, 98, size: 15, weight: .semibold, color: purple)
text("If macOS blocks it: System Settings > Privacy & Security > scroll to Security > Open Anyway.", 62, 74, size: 13.5, color: ink)
text("Then click OK or Allow when macOS asks to let it control Chrome and accept network", 62, 52, size: 13.5, color: ink)
text("connections. The app explains each question first.", 62, 32, size: 13.5, color: ink)

NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
