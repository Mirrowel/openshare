// Footer styles (src/footer-styles/NN.css, picked by `?footer=N`): a style
// must stay inside its own scope and off the base's turf. Runs before every
// build (package.json "build"), so a stray rule fails the build.
//   node scripts/footer-style-check.mjs
import { readFileSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const styles = join(here, "..", "src", "footer-styles")
const FOOTER_STYLES = Number(/\bFOOTER_STYLES = (\d+)/.exec(readFileSync(join(here, "..", "src", "footer-style.ts"), "utf8"))?.[1] ?? -1)

const LITERAL_COLOR = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/
// what a style may never set on a footer band (the base owns the band and
// its reveal); `line-height` is not in it
const BANNED_ON_BAND = /(^|[^-a-z])(height|min-height|max-height|overflow(-[xy])?|opacity|visibility|transition|animation|display|position)\s*:/
// the two bands: the kit's copy wrappers, and the same wrapper marked as a turn's end
const BAND = /copy-wrapper|data-osh-turn-footer/

/** split `text` at `sep` outside parentheses and brackets */
const topSplit = (text, sep) => {
  const out = []
  let depth = 0
  let cur = ""
  for (const ch of text) {
    if (ch === "(" || ch === "[") depth++
    else if (ch === ")" || ch === "]") depth--
    if (ch === sep && depth === 0) {
      out.push(cur)
      cur = ""
    } else cur += ch
  }
  out.push(cur)
  return out
}

let problems = 0
const report = (file, what) => {
  problems++
  console.error(`footer-style-check: ${file}: ${what}`)
}

const files = readdirSync(styles).filter((f) => /^\d\d\.css$/.test(f)).sort()
// a style nothing imports never loads
const index = readFileSync(join(here, "..", "src", "footer-styles.css"), "utf8")
for (let n = 0; n <= FOOTER_STYLES; n++) {
  const name = `${String(n).padStart(2, "0")}.css`
  if (!files.includes(name)) report(name, "missing (FOOTER_STYLES counts it)")
  if (!index.includes(`@import "./footer-styles/${name}";`)) report(name, "not imported by src/footer-styles.css")
}
for (const file of files) {
  const n = String(Number(file.slice(0, 2)))
  const raw = readFileSync(join(styles, file), "utf8")
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, "")
  if (Number(n) > FOOTER_STYLES) report(file, "beyond FOOTER_STYLES: no URL reaches it")
  if (!new RegExp(`Footer style ${n}\\b`).test(raw)) report(file, `its header does not name style ${n}`)
  const rules = topSplit(text, "}").map((r) => r.trim()).filter(Boolean)
  for (const rule of rules) {
    const at = rule.indexOf("{")
    if (at < 0) continue
    const body = rule.slice(at + 1)
    for (const sel of topSplit(rule.slice(0, at), ",").map((s) => s.trim()).filter(Boolean)) {
      if (!sel.startsWith(`:root[data-osh-footer="${n}"]`)) report(file, `selector outside the style's scope: ${sel.slice(0, 90)}`)
      if (BAND.test(sel) && BANNED_ON_BAND.test(body)) report(file, `sets a band property the base owns: ${sel.slice(0, 70)}`)
    }
    const literal = body.match(LITERAL_COLOR)
    if (literal) report(file, `literal color "${literal[0]}" (tokens only)`)
    const size = body.match(/(?<![-a-z])font-size\s*:\s*(\d+)px/)
    if (size && (Number(size[1]) < 10 || Number(size[1]) > 13)) report(file, `font-size ${size[1]}px outside 10 to 13`)
  }
}

if (problems) {
  console.error(`footer-style-check: ${problems} problem(s) in ${files.length} style files`)
  process.exit(1)
}
console.log(`footer-style-check: ${files.length} styles clean`)
