// Draws the app icon (macOS only; the PNGs are committed, so you only need this to change the design).
// Run: swift scripts/make-icon.swift
//   public/icons/app-icon-1024.png   macOS app icon (rounded, with margin and shadow)
//   public/icons/apple-touch-icon.png, icon-192.png, icon-512.png   full-bleed squares for iPad / web
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "public/icons"

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
  NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: a)
}

/// Draws the artwork into `rect` (a square).
func art(_ rect: NSRect) {
  let s = rect.width
  func P(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: rect.minX + x * s, y: rect.minY + y * s) }

  // background: ScreenCue's deep purple, a touch lighter at the top
  NSGradient(starting: rgb(0x6a2bcb), ending: rgb(0x4f1ca3))!.draw(in: rect, angle: -90)

  // three lines of "script": the middle one (white, heavier) is the line being read. Measured from the top.
  let lines: [(y: CGFloat, h: CGFloat, w: CGFloat, color: NSColor)] = [
    (0.22, 0.10, 0.44, rgb(0xa78bfa)),
    (0.44, 0.13, 0.50, rgb(0xffffff)),
    (0.69, 0.10, 0.38, rgb(0xa78bfa)),
  ]
  for l in lines {
    let r = NSRect(x: rect.minX + 0.34 * s, y: rect.minY + (1 - l.y - l.h) * s, width: l.w * s, height: l.h * s)
    l.color.setFill()
    NSBezierPath(roundedRect: r, xRadius: l.h * s / 2, yRadius: l.h * s / 2).fill()
  }

  // reading-line marker
  let cy: CGFloat = 1 - 0.505
  let arrow = NSBezierPath()
  arrow.move(to: P(0.14, cy + 0.105))
  arrow.line(to: P(0.29, cy))
  arrow.line(to: P(0.14, cy - 0.105))
  arrow.close()
  rgb(0xfacc15).setFill()
  arrow.fill()
}

func png(_ size: Int, _ draw: () -> Void) -> Data {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4,
                             hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  NSGraphicsContext.current?.imageInterpolation = .high
  draw()
  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])!
}

func write(_ data: Data, _ name: String) {
  try! data.write(to: URL(fileURLWithPath: "\(out)/\(name)"))
  print("wrote", name)
}

// full-bleed squares (iOS / the web apply their own rounding)
for (name, size) in [("apple-touch-icon.png", 180), ("icon-192.png", 192), ("icon-512.png", 512)] {
  write(png(size) { art(NSRect(x: 0, y: 0, width: size, height: size)) }, name)
}

// macOS app icon: 1024 canvas, 824 rounded square with a soft shadow
write(png(1024) {
  let body = NSRect(x: 100, y: 100, width: 824, height: 824)
  let shape = NSBezierPath(roundedRect: body, xRadius: 185, yRadius: 185)
  NSGraphicsContext.saveGraphicsState()
  let sh = NSShadow()
  sh.shadowColor = NSColor.black.withAlphaComponent(0.45)
  sh.shadowBlurRadius = 24
  sh.shadowOffset = NSSize(width: 0, height: -12)
  sh.set()
  NSColor.black.setFill()
  shape.fill()
  NSGraphicsContext.restoreGraphicsState()
  NSGraphicsContext.saveGraphicsState()
  shape.addClip()
  art(body)
  NSGraphicsContext.restoreGraphicsState()
  rgb(0xffffff, 0.10).setStroke()
  shape.lineWidth = 3
  shape.stroke()
}, "app-icon-1024.png")
