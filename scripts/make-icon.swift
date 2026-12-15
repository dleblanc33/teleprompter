// Draws the app icons from the ScreenCue logo (macOS only; the PNGs are committed, so you only need this to change the design).
// Run: swift scripts/make-icon.swift
//   public/icons/app-icon-1024.png   macOS app icon (rounded, with margin and shadow)
//   public/icons/apple-touch-icon.png, icon-192.png, icon-512.png   full-bleed squares for iPad / web
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "public/icons"

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
  NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: a)
}

/// Draws the artwork into `rect` (a square): the ScreenCue logo (public/icons/screencue-logo.png, 1024px,
/// lavender background included). Replace that file to change the icon.
let logo = NSImage(contentsOfFile: "\(out)/screencue-logo.png")!
func art(_ rect: NSRect) {
  logo.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1.0)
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
