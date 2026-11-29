// Shared clock for the subagent running-sweep. Every card's two pseudos run
// the same 2.6s keyframes; pausing an offscreen card (IntersectionObserver)
// freezes its phase, and cards re-entering view at different times drift
// apart. All cards are phase-LOCKED to one page-wide timeline instead: at
// mount and at every re-entry, the card restarts its animations with
// animation-delay = -(elapsed mod 2600ms), so every visible card sweeps in
// unison and pausing never desyncs them.
const DUR = 2600
const T0 = performance.now()

let installed = false

const relock = (el: HTMLElement) => {
  if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return
  const delay = -((performance.now() - T0) % DUR)
  el.style.setProperty("--osh-phase", `${delay}ms`)
  // animation-delay only applies at start: kill and restart the pseudos'
  // animations so the new delay takes; two rAFs guarantee the kill
  // committed before the restart
  el.setAttribute("data-osh-relock", "")
  requestAnimationFrame(() => requestAnimationFrame(() => el.removeAttribute("data-osh-relock")))
}

export function installSubagentMotion() {
  if (installed) return
  installed = true

  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const el = e.target as HTMLElement
        if (e.isIntersecting) {
          el.removeAttribute("data-osh-off")
          relock(el)
        } else {
          el.setAttribute("data-osh-off", "")
        }
      }
    },
    { rootMargin: "120px" },
  )

  const watch = (el: HTMLElement) => {
    if (el.dataset.oshWatched) return
    el.dataset.oshWatched = "1"
    io.observe(el)
    relock(el)
  }
  const forget = (el: HTMLElement) => {
    // the observer holds its targets: a card whose row left the virtual
    // window must be released, or its whole subtree stays pinned
    io.unobserve(el)
    delete el.dataset.oshWatched
  }
  // only the changed subtrees are scanned: rows mount and unmount
  // constantly while the reader scrolls, and a whole-document walk per
  // mutation ran on every scroll frame
  const scan = (node: Node, visit: (el: HTMLElement) => void) => {
    if (!(node instanceof Element)) return
    if (node instanceof HTMLElement && node.matches(".osh-task-wrap")) visit(node)
    for (const el of node.querySelectorAll<HTMLElement>(".osh-task-wrap")) visit(el)
  }
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) scan(n, watch)
      for (const n of r.removedNodes) scan(n, forget)
    }
  }).observe(document.body, { childList: true, subtree: true })
  for (const el of document.querySelectorAll<HTMLElement>(".osh-task-wrap")) watch(el)
}
