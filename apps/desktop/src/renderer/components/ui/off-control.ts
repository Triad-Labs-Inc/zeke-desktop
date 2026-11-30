/**
 * A control that is off (`data-disabled`) but still takes the pointer, so
 * its tooltip can say why, while the pointer changes nothing of its look:
 * no hover background. A variant adds its own colours to keep (the text,
 * a pressed tint). The bar's buttons, Add reaction and the quick
 * reactions use it.
 */
export const offTakesPointerClass =
  "data-disabled:pointer-events-auto data-disabled:hover:bg-transparent";
