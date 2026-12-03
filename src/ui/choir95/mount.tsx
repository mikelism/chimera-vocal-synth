import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Choir95 } from "./Choir95.tsx";

/** Choir 95's own entry: the page doesn't load the main app's screens (275 kB of script). */
export function mount(root: HTMLElement): void {
  root.replaceChildren();
  createRoot(root).render(
    <StrictMode>
      <Choir95 />
    </StrictMode>,
  );
}
