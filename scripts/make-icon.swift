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

  // background
  // palette: deep indigo background, purple glow, lavender text, yellow highlight
  NSGradient(starting: rgb(0x2a2670), ending: rgb(0x100e30))!.draw(in: rect, angle: -90)

  // soft glow behind the reading line
  let glow = NSGradient(colors: [rgb(0x7c3aed, 0.0), rgb(0x7c3aed, 0.45), rgb(0x7c3aed, 0.0)])!
  glow.draw(in: NSRect(x: rect.minX, y: rect.minY + 0.43 * s, width: s, height: 0.14 * s), angle: 90)

  // lines of "script" text: the middle one is the line being read
  let widths: [CGFloat] = [0.50, 0.62, 0.44, 0.60, 0.52, 0.64, 0.40]
  let rows = widths.count
  let x0: CGFloat = 0.24
  let barH: CGFloat = 0.055
  for i in 0..<rows {
    let d = abs(i - rows / 2)
    let y = 0.5 + CGFloat(rows / 2 - i) * 0.105 - barH / 2   // centre row at the middle
    let alpha: CGFloat = d == 0 ? 1.0 : (d == 1 ? 0.55 : (d == 2 ? 0.30 : 0.15))
    let r = NSRect(x: rect.minX + x0 * s, y: rect.minY + y * s, width: widths[i] * s, height: barH * s)
    let path = NSBezierPath(roundedRect: r, xRadius: barH * s / 2, yRadius: barH * s / 2)
    (d == 0 ? rgb(0xfacc15) : rgb(0xf5f0ff, alpha)).setFill()
    path.fill()
  }

  // reading-line arrow
  let cy: CGFloat = 0.5
  let arrow = NSBezierPath()
  arrow.move(to: P(0.085, cy + 0.052))
  arrow.line(to: P(0.17, cy))
  arrow.line(to: P(0.085, cy - 0.052))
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
