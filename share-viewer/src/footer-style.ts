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
// instead: for a moment after a scroll, whatever comes under the pointer
// has its footers marked, and a rule keyed on that mark fades them. The
// mark sits on each footer's own wrapper, never on <html>: an attribute
// toggled on the root restyled the whole document twice per scroll burst
// (about 340ms on a full transcript). After a scroll the browser re-states
// the pointer with a mouseover on whatever now sits under it: that is the
// arrival heard here.
const FOOTERS = '[data-slot="user-message-copy-wrapper"], [data-slot="text-part-copy-wrapper"], [data-osh-turn-footer]'
function installRevealGuard() {
  if (!matchMedia("(hover: hover)").matches) return
  let until = 0
  const marked = new Set<Element>()
  /** the footers of the message or row an element sits in */
  const footersUnder = (el: Element | null) => [
    ...(el?.closest('[data-component="user-message"], [data-component="text-part"]')?.querySelectorAll(FOOTERS) ??
      el?.closest('[data-timeline-row], [data-row-key]')?.querySelectorAll("[data-osh-turn-footer]") ??
      []),
  ]
  document.addEventListener(
    "scroll",
    () => {
      until = performance.now() + 400
    },
    { capture: true, passive: true },
  )
  document.addEventListener(
    "mouseover",
    (event) => {
      const own = footersUnder(event.target instanceof Element ? event.target : null)
      // a footer keeps its mark while the pointer stays in its row, so
      // moving inside the row never swaps its finished fade for the drawer
      for (const footer of marked) {
        if (own.includes(footer)) continue
        footer.removeAttribute("data-osh-fade")
        marked.delete(footer)
      }
      if (performance.now() >= until) return
      for (const footer of own) {
        footer.setAttribute("data-osh-fade", "")
        marked.add(footer)
      }
    },
    { capture: true, passive: true },
  )
}
