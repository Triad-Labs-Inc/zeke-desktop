import { useState } from "react";

let forms = 0;

/**
 * A name for one form's elements that no other form in the window has.
 * `useId` starts over in each React root, so two cards drawn by two roots
 * would share theirs, and with them their labels and radio groups.
 */
export const useFormId = (): string => {
  const [formId] = useState(() => {
    forms += 1;
    return `question-form-${forms}`;
  });
  return formId;
};
