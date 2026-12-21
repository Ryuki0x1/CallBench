import { useMediaQuery } from "./useMediaQuery";

/** Reads the OS reduced-motion preference without depending on a motion library. */
export function useReducedMotion(): boolean {
  return useMediaQuery("(prefers-reduced-motion: reduce)");
}
