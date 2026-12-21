/**
 * The class that keeps an element, and everything inside it, out of session
 * replay (`lib/analytics.ts`). The dialogs, menus and popovers in
 * `components/ui` carry it themselves: they open over any page, so a page's
 * own class does not always cover them.
 */
export const noCaptureClass = "ph-no-capture";
