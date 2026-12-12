import ExpoModulesCore

public final class SelectionMenuModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SelectionMenu")

    View(SelectionMenuView.self) {
      Events("onComment")

      Prop("commentEnabled") { (view: SelectionMenuView, enabled: Bool?) in
        view.commentEnabled = enabled ?? false
      }
    }
  }
}
