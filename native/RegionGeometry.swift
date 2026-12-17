import CoreGraphics

// AppKit view points grow upward. Display capture points grow downward.
func captureRegion(from start: CGPoint, to end: CGPoint, display: CGRect) -> CGRect? {
    guard [start.x, start.y, end.x, end.y, display.minX, display.minY, display.width, display.height].allSatisfy(\.isFinite),
          display.width > 0, display.height > 0 else { return nil }
    let local = CGRect(x: min(start.x, end.x), y: min(start.y, end.y),
                       width: abs(end.x - start.x), height: abs(end.y - start.y))
        .intersection(CGRect(origin: .zero, size: display.size))
    guard !local.isNull, local.width >= 8, local.height >= 8 else { return nil }
    return CGRect(x: display.minX + local.minX, y: display.minY + display.height - local.maxY,
                  width: local.width, height: local.height)
}
