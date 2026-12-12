import ExpoModulesCore
import UIKit
import WebKit

/// A container for the doc editor's web view that adds Comment to the
/// text selection menu iOS shows over it.
///
/// Over editable text, the web view's edit menu asks its responder chain
/// to build the menu, and this view is on that chain, so overriding
/// `buildMenu(with:)` is enough: no swizzling, no private API. Over text
/// that only reads, WebKit asks the web view alone; react-native-webview
/// is patched to pass that on to the views around it
/// (`patches/react-native-webview@14.0.1.patch`). Cut, Copy, Paste and Look Up
/// stay as iOS builds them; Comment goes in its own inline group right
/// after them, only while text is selected (the web view can copy) and
/// the editor allows comments.
public final class SelectionMenuView: ExpoView {
  /// Fired when the person taps Comment. The selection stays as it was,
  /// so the editor reads it itself.
  let onComment = EventDispatcher()

  var commentEnabled = false

  private static let commentMenuIdentifier = UIMenu.Identifier("so.zeke.selectionMenu.comment")

  public override func buildMenu(with builder: any UIMenuBuilder) {
    super.buildMenu(with: builder)

    // Only the selection (context) menu: not the main menu bar of an iPad
    // keyboard or a Mac, nor any other system's menu.
    guard builder.system == UIMenuSystem.context else { return }
    guard commentEnabled, hasSelectedText() else { return }
    guard builder.menu(for: Self.commentMenuIdentifier) == nil else { return }

    let comment = UIAction(title: "Comment") { [weak self] _ in
      self?.onComment([:])
    }
    let group = UIMenu(
      title: "",
      identifier: Self.commentMenuIdentifier,
      options: .displayInline,
      children: [comment]
    )
    // Inserting next to a menu the builder lacks raises, so a menu built
    // without the standard edit group gets Comment at its end instead.
    if builder.menu(for: .standardEdit) != nil {
      builder.insertSibling(group, afterMenu: .standardEdit)
    } else {
      builder.insertChild(group, atEndOfMenu: .root)
    }
  }

  /// Whether the web view holds a selection: it can copy only then, never
  /// with a bare caret.
  private func hasSelectedText() -> Bool {
    guard let webView = Self.descendantWebView(of: self) else { return false }
    return webView.canPerformAction(
      #selector(UIResponderStandardEditActions.copy(_:)),
      withSender: nil
    )
  }

  private static func descendantWebView(of view: UIView) -> WKWebView? {
    if let webView = view as? WKWebView {
      return webView
    }
    for subview in view.subviews {
      if let found = descendantWebView(of: subview) {
        return found
      }
    }
    return nil
  }
}
