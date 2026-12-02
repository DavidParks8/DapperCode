import ExpoModulesCore
import UIKit

public class WindowLayoutModule: Module {
  public func definition() -> ModuleDefinition {
    Name("WindowLayout")
    View(WindowLayoutObserverView.self) {
      Events("onWindowLayoutChange")
    }
  }
}

/// Non-interactive subview constrained to `UIView.keyboardLayoutGuide` so UIKit's Auto Layout
/// pass notifies the observer whenever the keyboard shows, hides, resizes across foldable poses,
/// or settles after a display switch.
private final class KeyboardGuideTrackerView: UIView {
  var onLayout: (() -> Void)?

  override func layoutSubviews() {
    super.layoutSubviews()
    onLayout?()
  }
}

/// A full-window, non-interactive view that reports the traits React Native cannot observe: size
/// classes, where the system places vertical bars, the reserved regions that divide or cover the
/// window (such as a fold or camera), and the keyboard's window-space overlap.
final class WindowLayoutObserverView: ExpoView {
  let onWindowLayoutChange = EventDispatcher()
  private var lastPayload: NSDictionary?
  private let keyboardTracker = KeyboardGuideTrackerView()
  private var keyboardObservers: [NSObjectProtocol] = []

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    configureKeyboardTracking()
  }

  deinit {
    for observer in keyboardObservers {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      lastPayload = nil
    } else {
      setNeedsLayout()
    }
  }

  // UIKit tracks traits and reserved regions read here and lays the view out again when they change.
  override func layoutSubviews() {
    super.layoutSubviews()
    emitWindowLayoutIfChanged()
  }

  private func configureKeyboardTracking() {
    guard #available(iOS 17.0, *) else { return }
    keyboardLayoutGuide.usesBottomSafeArea = false
    keyboardTracker.translatesAutoresizingMaskIntoConstraints = false
    keyboardTracker.backgroundColor = .clear
    keyboardTracker.isUserInteractionEnabled = false
    keyboardTracker.isAccessibilityElement = false
    keyboardTracker.onLayout = { [weak self] in
      self?.emitWindowLayoutIfChanged()
    }
    addSubview(keyboardTracker)
    NSLayoutConstraint.activate([
      keyboardTracker.topAnchor.constraint(equalTo: keyboardLayoutGuide.topAnchor),
      keyboardTracker.bottomAnchor.constraint(equalTo: keyboardLayoutGuide.bottomAnchor),
      keyboardTracker.leadingAnchor.constraint(equalTo: keyboardLayoutGuide.leadingAnchor),
      keyboardTracker.trailingAnchor.constraint(equalTo: keyboardLayoutGuide.trailingAnchor),
    ])

    let center = NotificationCenter.default
    let notifications: [NSNotification.Name] = [
      UIResponder.keyboardWillShowNotification,
      UIResponder.keyboardDidShowNotification,
      UIResponder.keyboardWillHideNotification,
      UIResponder.keyboardDidHideNotification,
      UIResponder.keyboardWillChangeFrameNotification,
      UIResponder.keyboardDidChangeFrameNotification,
    ]
    keyboardObservers = notifications.map { name in
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        guard let self, window != nil else { return }
        setNeedsLayout()
      }
    }
  }

  private func emitWindowLayoutIfChanged() {
    guard window != nil, !bounds.isEmpty else { return }
    var payload: [String: Any] = [
      "horizontalSizeClass": Self.name(of: traitCollection.horizontalSizeClass),
      "verticalSizeClass": Self.name(of: traitCollection.verticalSizeClass),
      "verticalBarEdge": verticalBarEdge(),
      "divisions": regions(division: true).map(Self.dictionary(from:)),
      "occlusions": regions(division: false).map(Self.dictionary(from:)),
      "windowSize": [
        "width": Double(bounds.width),
        "height": Double(bounds.height),
      ],
    ]
    if let statusBar = window?.windowScene?.statusBarManager?.statusBarFrame, !statusBar.isEmpty {
      payload["statusBar"] = Self.dictionary(from: convert(statusBar, from: nil))
    }
    if let frame = verticalBarLayout() {
      payload["verticalBarLayout"] = Self.dictionary(from: frame)
    }
    if let frame = topBarLayout() {
      payload["topBarLayout"] = Self.dictionary(from: frame)
    }
    if let frame = headerLayout() {
      payload["headerLayout"] = Self.dictionary(from: frame)
    }
    if let overlap = keyboardOverlap() {
      payload["keyboardOverlap"] = overlap
    }
    let next = payload as NSDictionary
    if lastPayload?.isEqual(next) == true { return }
    lastPayload = next
    onWindowLayoutChange(payload)
  }

  /// Window-space overlap from the docked keyboard's top edge to the window's bottom edge, using
  /// `keyboardLayoutGuide` so coordinates always match `bounds` across display and pose switches.
  private func keyboardOverlap() -> Double? {
    guard #available(iOS 17.0, *) else { return nil }
    let frame = keyboardLayoutGuide.layoutFrame
    guard !frame.isNull, !frame.isInfinite, frame.height > 0 else { return 0 }
    let intersection = bounds.intersection(frame)
    guard !intersection.isNull, !intersection.isEmpty, intersection.height > 0 else { return 0 }
    let overlap = Double(max(0, bounds.maxY - intersection.minY))
    guard overlap.isFinite, overlap > 0.5 else { return 0 }
    return overlap
  }

  // Vertical bars and reserved regions ship in the iOS 27.1 SDK (UIKit 9127.0.85); older SDKs
  // report none, which keeps every bar horizontal.
  private func verticalBarEdge() -> String {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      switch traitCollection.verticalBarEdge {
      case .leading: return "leading"
      case .trailing: return "trailing"
      default: return "unspecified"
      }
    }
    #endif
    return "unspecified"
  }

  private func regions(division: Bool) -> [CGRect] {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      return reservedRegions(kind: division ? .division : .occlusion).map(\.frame)
    }
    #endif
    return []
  }

  private func verticalBarLayout() -> CGRect? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      let edge: UIRectEdge
      switch traitCollection.verticalBarEdge {
      case .leading: edge = .left
      case .trailing: edge = .right
      default: return nil
      }
      return bounds.inset(by: edgeInsets(for: .bar(onEdge: edge, extent: 48)))
    }
    #endif
    return nil
  }

  private func topBarLayout() -> CGRect? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *), verticalBarEdge() == "unspecified" {
      let edge: UIRectEdge = .top
      return bounds.inset(by: edgeInsets(for: .bar(onEdge: edge, extent: 48)))
    }
    #endif
    return nil
  }

  private func headerLayout() -> CGRect? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *), verticalBarEdge() != "unspecified" {
      return bounds.inset(by: edgeInsets(for: .safeArea(cornerAdaptation: .horizontal)))
    }
    #endif
    return nil
  }

  private static func name(of sizeClass: UIUserInterfaceSizeClass) -> String {
    switch sizeClass {
    case .compact: return "compact"
    case .regular: return "regular"
    default: return "unspecified"
    }
  }

  private static func dictionary(from rect: CGRect) -> [String: Double] {
    [
      "x": Double(rect.minX),
      "y": Double(rect.minY),
      "width": Double(rect.width),
      "height": Double(rect.height),
    ]
  }
}
