import { onCleanup } from "solid-js";

/** Calls `fn` whenever the window changes its size, for as long as the view is there. */
export const onWindowResize = (fn: () => void): void => {
  addEventListener("resize", fn);
  onCleanup(() => removeEventListener("resize", fn));
};

/** `requestAnimationFrame` for a view: what has not been drawn when the view goes never is. */
export const createFrames = (): ((draw: () => void) => void) => {
  const coming = new Set<number>();
  onCleanup(() => {
    for (const id of coming) cancelAnimationFrame(id);
  });
  return (draw) => {
    const id = requestAnimationFrame(() => {
      coming.delete(id);
      draw();
    });
    coming.add(id);
  };
};
