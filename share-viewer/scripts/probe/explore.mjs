// DOM exploration helper for writing probes: opens the fixture share and
// prints what the page exposes (attributes, landmarks, texts). Not a test.
//   node scripts/probe/explore.mjs [port] [hash] [view]
import path from "node:path"
import { existsSync } from "node:fs"
import { spawnSync } from "node:child_process"

const PORT = Number(process.argv[2] || 8791)
const HASH = process.argv[3] || ""
const VIEW = process.argv[4] || ""
const base = `http://127.0.0.1:${PORT}`
const npmCli = process.env.APPDATA ? path.join(process.env.APPDATA, "npm/node_modules/agent-browser/bin/agent-browser.js") : undefined
const AB = process.env.AGENT_BROWSER ?? (npmCli && existsSync(npmCli) ? npmCli : "agent-browser")
const S = "explore"
const ab = (args) => {
  const r = spawnSync(process.execPath, [AB, "--session", S, ...args], { encoding: "utf8", timeout: 90_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  return { out: r.stdout ?? "", err: r.stderr ?? "" }
}
const js = (code) => {
  const r = ab(["eval", "-b", Buffer.from(code).toString("base64")])
  const t = r.out.trim()
  try { return JSON.parse(t) } catch { return t }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

ab(["close"])
ab(["open"])
ab(["set", "viewport", "1280", "900"])
ab(["open", `${base}/s/aaaaaaaabbbbbbbbccccccccdddddddd${HASH}`])
if (VIEW) {
  await sleep(1500)
  js(`(() => { document.cookie = 'osh_settings=' + encodeURIComponent(JSON.stringify({ view: ${JSON.stringify(VIEW)} })) + '; Path=/; Max-Age=31536000; SameSite=Lax'; return 1 })()`)
  ab(["reload"])
}
for (let i = 0; i < 40; i++) {
  if ((js("document.querySelectorAll('[data-row-key]').length") ?? 0) > 3) break
  await sleep(500)
}
await sleep(3500)
console.log("URL", js("location.href"))
console.log("WIDTH", js("window.innerWidth"))
console.log("ROOTATTRS", JSON.stringify(js(`(() => [...document.documentElement.attributes, ...document.body.attributes].map((a) => a.name + '=' + a.value.slice(0, 40)))()`)))
// JS source: the ancestry of the element in `expr`, innermost first
const chainOf = (expr) => `(() => { const chain = []; let n = ${expr}; for (let i = 0; i < 5 && n; i++, n = n.parentElement) chain.push(n.tagName.toLowerCase() + (n.getAttribute('data-component') ? '[data-component=' + n.getAttribute('data-component') + ']' : '') + (n.getAttribute('data-slot') ? '[data-slot=' + n.getAttribute('data-slot') + ']' : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.split(' ').slice(0, 2).join('.') : '') + (n.getAttribute('title') ? '[title=' + n.getAttribute('title').slice(0, 30) + ']' : '') + (n.getAttribute('aria-label') ? '[aria-label=' + n.getAttribute('aria-label').slice(0, 30) + ']' : '') + (n.getAttribute('href') ? '[href=' + n.getAttribute('href').slice(-40) + ']' : '')); return chain.join(' < ') })()`
const find = (re) => `(() => [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && ${re}.test(e.textContent || '')).slice(0, 3).map((e) => ({ text: (e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 50), chain: ${chainOf("e")} })))()`
console.log("NAV", JSON.stringify(js(find("/^Prompt 12:/"))))
console.log("BANNER", JSON.stringify(js(find("/earlier messages|loading earlier/"))))
console.log("STATUS", JSON.stringify(js(find("/^(live|paused|completed|interrupted)$/"))))
console.log("SUBAGENT", JSON.stringify(js(find("/subagent job 5/i"))))
console.log("SCROLLER", JSON.stringify(js(`(() => { const sc = document.querySelector('[data-transcript-scroll]'); return sc ? { st: sc.scrollTop, sh: sc.scrollHeight, ch: sc.clientHeight, top: Math.round(sc.getBoundingClientRect().top), left: Math.round(sc.getBoundingClientRect().left), w: sc.clientWidth } : null })()`)))
console.log("ROWKEYS", JSON.stringify(js(`(() => [...document.querySelectorAll('[data-row-key]')].slice(0, 6).map((e) => e.dataset.rowKey.slice(-44)))()`)))
const snap = ab(["snapshot", "-i"])
console.log("SNAPSHOT\n" + snap.out.split("\n").slice(0, 34).join("\n"))
console.log("ERRORS", ab(["errors"]).out.trim())
if (VIEW) js(`(() => { document.cookie = 'osh_settings=; Path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT'; return 1 })()`)
ab(["close"])
