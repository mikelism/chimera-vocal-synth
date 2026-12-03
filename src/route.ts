/** `/choir95` is Choir 95's page (a trailing slash still counts). No imports: main.tsx reads it before the wasm loads. */
export function isChoir95(pathname: string = window.location.pathname): boolean {
  return (pathname.replace(/\/+$/, "") || "/") === "/choir95";
}
