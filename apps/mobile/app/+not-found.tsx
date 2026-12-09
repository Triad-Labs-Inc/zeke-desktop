import { Redirect } from "expo-router";

/** A link to a screen the app does not have yet: start from the top, where the guard decides. */
export default function NotFound() {
  return <Redirect href="/" />;
}
