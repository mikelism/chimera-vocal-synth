/**
 * A requestAnimationFrame loop that stops while its element is off screen. On a phone the wall's
 * screens stack in one column, and every one of them used to draw (and run its glow pass) each
 * frame while scrolled out of sight. A hidden tab already gets no frames from the browser.
 * Returns a stop function.
 */
export function frameLoop(el: Element, frame: (now: number) => void): () => void {
  let raf = 0;
  let visible = true;
  let stopped = false;
  const loop = (now: number) => {
    raf = 0;
    if (stopped || !visible) return;
    frame(now);
    raf = requestAnimationFrame(loop);
  };
  const io =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          visible = entries[entries.length - 1]?.isIntersecting ?? true;
          if (visible && !raf && !stopped) raf = requestAnimationFrame(loop);
        })
      : null;
  io?.observe(el);
  raf = requestAnimationFrame(loop);
  return () => {
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    io?.disconnect();
  };
}
