/**
 * OpenCode v2 TUI plugin implementation: builds a ShareHostApi adapter
 * over the v2 TUI plugin context so the unchanged share flows and settings
 * dialog run on both hosts, and registers the same commands (one reactive
 * keymap layer).
 *
 * Dialog bridging (family pattern): the v1 api exposes dialog components
 * that RETURN JSX rendered inside an enclosing `dialog.replace(render)`
 * entry; the v2 api only offers promise-based dialogs that open their own
 * host entry. The bridge reconciles the two — `replace()` invokes the
 * render thunk synchronously; if it returned nothing (a DialogX bridge
 * already opened the host's own dialog), the caller's onClose is parked
 * and invoked when that nested dialog is dismissed without a result.
 */

import { createSignal } from "solid-js"
import { buildShareCommand, registerCommands } from "./commands.js"
import type { ClientApi } from "./core.js"
import { createV2SidebarChip } from "./sidebar-v2.js"
import type { ShareDialogSelectOption, ShareHostApi, ShareHostKeymapLayer } from "./tui-host.js"
import { pickThemeToken, type V2KeymapCommand, type V2KeymapLayer, type V2TuiContext, type V2TuiSetup } from "./v2-types.js"

function buildV2Theme(context: V2TuiContext) {
  // Read theme/mode live inside the getter so mid-session theme switches
  // reach the flows.
  return {
    get current() {
      const theme = context.theme
      const dark = context.themeMode === "dark"
      const text = pickThemeToken(theme, "text", "default")
      return {
        text,
        textMuted: pickThemeToken(theme, "text", "subdued") ?? text,
        background: pickThemeToken(theme, "background", "default"),
        backgroundPanel: pickThemeToken(theme, "background", "surface", "offset") ?? pickThemeToken(theme, "background", "default"),
        primary: pickThemeToken(theme, "text", "action", "primary", "selected") ?? text,
        secondary: pickThemeToken(theme, "hue", dark ? "interactive" : "neutral", dark ? 300 : 700) ?? text,
        accent: pickThemeToken(theme, "hue", "accent", dark ? 200 : 800) ?? text,
        success: pickThemeToken(theme, "text", "feedback", "success", "default") ?? text,
        warning: pickThemeToken(theme, "text", "feedback", "warning", "default") ?? text,
        error: pickThemeToken(theme, "text", "feedback", "error", "default") ?? text,
        info: pickThemeToken(theme, "text", "feedback", "info", "default") ?? text,
      }
    },
  }
}

function convertKeymapLayer(layer: ShareHostKeymapLayer): V2KeymapLayer {
  const bindingsByName = new Map<string, string[]>()
  for (const binding of layer.bindings ?? []) {
    if (!binding?.cmd) continue
    const keys = bindingsByName.get(binding.cmd) ?? []
    keys.push(binding.key)
    bindingsByName.set(binding.cmd, keys)
  }
  const commands: V2KeymapCommand[] = (layer.commands ?? []).map((command) => ({
    id: command.name,
    title: command.title ?? command.name,
    description: command.desc,
    group: command.group ?? command.category,
    palette: true as const,
    ...(command.slashName ? { slash: { name: command.slashName, ...(command.slashAliases?.length ? { aliases: command.slashAliases } : {}) } } : {}),
    ...(command.suggested !== undefined ? { suggested: command.suggested } : {}),
    ...(command.enabled !== undefined ? { enabled: command.enabled } : {}),
    ...(bindingsByName.get(command.name)?.length ? { bind: bindingsByName.get(command.name)!.join(",") } : {}),
    run: (_input?: string, event?: { preventDefault?: () => void; stopPropagation?: () => void }) =>
      command.run({
        event: event
          ? {
              preventDefault: () => event.preventDefault?.(),
              stopPropagation: () => event.stopPropagation?.(),
            }
          : undefined,
      }),
  }))
  return { mode: layer.mode ?? "global", priority: layer.priority, commands }
}

/** Builds the v1-shaped ShareHostApi facade over a v2 TUI plugin context. */
export function buildV2HostApi(context: V2TuiContext): ShareHostApi {
  const disposeFns: Array<() => void> = []

  // --- kv: synchronous read-your-writes mirror over the persistent store ---
  const [kvStore, kvMutate] = context.storage.store("kv", { initial: {} as Record<string, unknown> })
  const kvMirror: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(kvStore as Record<string, unknown>)) kvMirror[key] = value
  const kv = {
    get<Value = unknown>(key: string, fallback?: Value): Value {
      const value = key in kvMirror ? kvMirror[key] : (kvStore as Record<string, unknown>)[key]
      return (value === undefined ? fallback : value) as Value
    },
    set(key: string, value: unknown) {
      kvMirror[key] = value
      void kvMutate((draft) => {
        draft[key] = value
      }).catch(() => undefined)
    },
  }

  // --- dialog bridging (see module doc comment) ---
  const dialog = context.ui.dialog
  let nestedOnClose: (() => void) | undefined
  const settleNested = (dismissed: boolean) => {
    const onClose = nestedOnClose
    nestedOnClose = undefined
    if (dismissed) onClose?.()
  }

  return {
    hostVersion: 2,
    app: { version: context.app?.version },
    client: context.client as unknown as ClientApi,
    kv,
    lifecycle: {
      onDispose(fn: () => void) {
        disposeFns.push(fn)
      },
    },
    theme: buildV2Theme(context),
    ui: {
      toast: (input) => {
        try {
          context.ui.toast.show({ title: input.title, message: input.message, variant: input.variant, duration: input.duration })
        } catch {
          /* toasts must never crash the flows */
        }
      },
      dialog: {
        replace(renderer: unknown, onClose?: () => void) {
          nestedOnClose = undefined
          let content: unknown
          try {
            content = typeof renderer === "function" ? (renderer as () => unknown)() : renderer
          } catch {
            content = undefined
          }
          if (content === undefined || content === null) {
            nestedOnClose = onClose
            return
          }
          dialog.show(() => content, onClose)
        },
        clear() {
          nestedOnClose = undefined
          dialog.clear()
        },
        setSize(size: string) {
          try {
            dialog.set({ size })
          } catch {
            /* size hints are best-effort */
          }
        },
      },
      // Promise menus (v2 host dialogs are host-native and fully keyed).
      async showMenu<Value>(props: { title: string; options: ShareDialogSelectOption<Value>[]; current?: Value; hint?: string }): Promise<Value | undefined> {
        const value = await dialog.select({
          title: props.title,
          placeholder: props.hint,
          current: props.current,
          options: props.options.map((option) => ({
            title: option.title,
            value: option.value,
            description: option.description,
            category: option.category,
            disabled: option.disabled,
          })),
        })
        return value as Value | undefined
      },
      async showConfirm(props: { title: string; message: string; confirmLabel?: string }) {
        return (await dialog.confirm({ title: props.title, message: props.message, label: { confirm: props.confirmLabel } })) === true
      },
      async showAlert(props: { title: string; message: string }) {
        await dialog.alert({ title: props.title, message: props.message })
      },
      async showPrompt(props: { title: string; placeholder?: string; value?: string }) {
        return await dialog.prompt({ title: props.title, placeholder: props.placeholder, value: props.value })
      },
      DialogSelect(props) {
        void dialog
          .select({
            title: props.title,
            placeholder: props.placeholder,
            current: props.current,
            options: props.options.map((option) => ({
              title: option.title,
              value: option.value,
              description: option.description,
              category: option.category,
              disabled: option.disabled,
            })),
          })
          .then((value) => {
            if (value === undefined) {
              settleNested(true)
              return
            }
            settleNested(false)
            const option = props.options.find((item) => item.value === value)
            if (option) props.onSelect(option)
          })
          .catch(() => settleNested(true))
      },
      DialogPrompt(props) {
        void dialog
          .prompt({ title: props.title, placeholder: props.placeholder, value: props.value })
          .then((value) => {
            settleNested(value === undefined)
            if (value === undefined) props.onCancel?.()
            else props.onConfirm(value)
          })
          .catch(() => {
            settleNested(true)
            props.onCancel?.()
          })
      },
      DialogConfirm(props) {
        void dialog
          .confirm({ title: props.title, message: props.message, label: { confirm: props.confirmLabel } })
          .then((result) => {
            settleNested(result !== true)
            if (result === true) props.onConfirm()
            else props.onCancel?.()
          })
          .catch(() => {
            settleNested(true)
            props.onCancel?.()
          })
      },
      DialogAlert(props) {
        void dialog
          .alert({ title: props.title, message: props.message })
          .then(() => {
            settleNested(false)
            props.onConfirm?.()
          })
          .catch(() => {
            settleNested(true)
            props.onConfirm?.()
          })
      },
    },
    keymap: {
      registerLayer(layer: ShareHostKeymapLayer) {
        // v2 layers are reactive: the input function re-evaluates when the
        // signal flips, so "unregistering" disables the layer.
        const [active, setActive] = createSignal(true)
        try {
          context.keymap.layer(() =>
            active()
              ? convertKeymapLayer(layer)
              : { mode: "global", enabled: false, commands: [], bindings: [] },
          )
        } catch {
          return () => undefined
        }
        return () => {
          setActive(false)
        }
      },
    },
    sessionInfo: () => undefined,
    currentSessionID: undefined,
    clipboard: {
      // same belt-and-braces as the v1 facade: navigator may resolve as a
      // silent no-op in the TUI runtime; OSC52 is the reliable path
      async write(text) {
        let ok = false
        try {
          const clip = (navigator as unknown as { clipboard?: { writeText?: (t: string) => Promise<void> } }).clipboard
          if (typeof clip?.writeText === "function") {
            await clip.writeText(text).then(
              () => {
                ok = true
              },
              () => {},
            )
          }
        } catch {}
        try {
          process.stdout.write(`\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`)
          ok = true
        } catch {}
        return ok
      },
    },
  }
}

/**
 * v2 TUI plugin setup: registers the share commands (one reactive keymap
 * layer) and the sidebar chip (the host's `sidebar.footer` slot). Session
 * context (currentSessionID) is not published by the v2 context yet; the
 * commands resolve the session at run time.
 */
export function createV2TuiSetup(): V2TuiSetup {
  return async (context: V2TuiContext) => {
    const host = buildV2HostApi(context)
    const sessionID = () => host.currentSessionID?.() ?? undefined
    const unregister = registerCommands(host, sessionID)
    // the chip gets the live /share command instance so a click on a
    // gone/dead share opens the share manager instead of copying a dead link
    const shareCommand = buildShareCommand(host, sessionID)
    const unregisterChip = context.ui.slot ? createV2SidebarChip(context, { onShareCommand: () => void shareCommand.run({}) }) : () => undefined
    return () => {
      try {
        unregister()
      } catch {}
      try {
        unregisterChip()
      } catch {}
    }
  }
}
