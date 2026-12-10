// The reveal of a footer: it slides out of the message it belongs to when
// the pointer arrives, and a footer that comes under a still pointer while
// the page scrolls only fades. The motion itself is CSS (src/app.css,
// "Reveal"); this marks the footers that fade.

// After a scroll the browser re-states the pointer with a mouseover on
// whatever now sits under it: that is the arrival heard here. For a moment
// after a scroll, the footers of the row under the pointer are marked, and
// a rule keyed on that mark fades them instead of sliding. The mark sits on
// each footer's own wrapper, never on <html>: an attribute toggled on the
// root restyled the whole document twice per scroll burst (about 340ms on a
// full transcript).
const FOOTERS = '[data-slot="user-message-copy-wrapper"], [data-slot="text-part-copy-wrapper"], [data-osh-turn-footer]'

/** Arm the fade for footers that arrive under a still pointer. */
export function installFooterReveal() {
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
