// Footer styles: `?footer=N` picks the look of the prompt and turn footers,
// 0 (the default) through FOOTER_STYLES. The choice is one attribute on
// <html>; every style is one stylesheet scoped to it (src/footer-styles/).

/** the highest `?footer=N` there is a style sheet for */
export const FOOTER_STYLES = 16

/** The style named by a page URL, 0 when absent or unknown. */
export function footerStyleFrom(search: string): number {
  const raw = new URLSearchParams(search).get("footer")
  if (!raw || !/^\d{1,2}$/.test(raw)) return 0
  const n = Number(raw)
  return n <= FOOTER_STYLES ? n : 0
}

/** Stamp the URL's footer style on <html> and arm the reveal guard. */
export function applyFooterStyle() {
  document.documentElement.dataset.oshFooter = String(footerStyleFrom(location.search))
  installRevealGuard()
}

// The drawer reveal plays for a pointer that arrives at a row. A row that
// arrives under a still pointer (the page scrolling) gets a plain fade
// instead: <html> is marked for a moment after every scroll event and
// unmarked the moment the pointer moves. A move that changes no coordinate
// is the browser re-stating the pointer after a scroll, not an arrival; a
// pressed button is a drag.
function installRevealGuard() {
  if (!matchMedia("(hover: hover)").matches) return
  const root = document.documentElement
  let timer: number | undefined
  let x = -1
  let y = -1
  document.addEventListener(
    "scroll",
    () => {
      root.toggleAttribute("data-osh-scrolling", true)
      clearTimeout(timer)
      timer = window.setTimeout(() => root.removeAttribute("data-osh-scrolling"), 400)
    },
    { capture: true, passive: true },
  )
  document.addEventListener(
    "pointermove",
    (event) => {
      if (event.buttons || (event.clientX === x && event.clientY === y)) return
      x = event.clientX
      y = event.clientY
      clearTimeout(timer)
      root.removeAttribute("data-osh-scrolling")
    },
    { capture: true, passive: true },
  )
}
