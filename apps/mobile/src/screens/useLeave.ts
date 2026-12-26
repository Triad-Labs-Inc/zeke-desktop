import { useRouter } from "expo-router";

/** Back to the screen before this one, or to the Spaces tab when there is none (a link opened it). */
export const useLeave = () => {
  const router = useRouter();
  return () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/docs");
    }
  };
};
