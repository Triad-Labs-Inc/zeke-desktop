const darkQuery = "(prefers-color-scheme: dark)";

/**
 * Keeps the `dark` class on <html> in step with the operating system's
 * appearance. A class, not a media query in CSS, because theme exports such
 * as tweakcn's put their dark values under `.dark`.
 *
 * Returns a function that stops following.
 */
export function followSystemAppearance(): () => void {
  const media = window.matchMedia(darkQuery);

  const apply = () => {
    document.documentElement.classList.toggle("dark", media.matches);
  };

  apply();
  media.addEventListener("change", apply);
  return () => media.removeEventListener("change", apply);
}
