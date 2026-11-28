/** @jsxImportSource @opentui/solid */
import { createEffect, createRoot, createSignal, on, onCleanup, onMount } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { Quota, type QuotaService } from "./rpc.js"

// Where the per-model quota goes: the line right above the prompt box. The line inside the box that
// holds agent, model and provider is not an exposed slot, and "prompt.footer" lands on the bottom row.
const FOOTER_SLOT = "session.composer.top"
// The quota endpoints are unofficial and rate limit, so each provider's data is refreshed lazily (when a turn
// ends or the TUI starts, only for the current model's provider), never on a timer.
const TTL_MS = 10 * 60_000
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
const SHORT: Record<string, string> = { weekly: "wk", monthly: "mo" }

type Part = { text: string; fg: string; bg?: string }

// Used percent from which a window moves up a level: success -> warning -> in between -> error.
const WARNING_AT = 70
const HIGH_AT = 90
const DANGER_AT = 95
// Used only when the theme lacks the token (colors come from the theme's text.feedback.*.base).
const FEEDBACK_FALLBACK = { success: "#7fd88f", warning: "#f5a742", error: "#e06c75" }

const BAR_WIDTH = 10
const FOOTER_LEAD = "  "
// A reset credit further away than this is not worth an alert; it would squeeze out the usage line.
const MAX_ALERT_HOURS = 24 * 365

// OpenCode runs the TUI in Bun. stringWidth is the renderer's cell count: wide glyphs take two cells and
// combining marks take none, unlike String.length.
const cellWidth = (text: string): number => {
  const bun = (globalThis as { Bun?: { stringWidth?: (text: string) => number } }).Bun
  const width = typeof bun?.stringWidth === "function" ? bun.stringWidth(text) : undefined
  return typeof width === "number" && width >= 0 ? width : [...text].length
}

const Segmenter = (
  Intl as {
    Segmenter?: new () => { segment(input: string): Iterable<{ segment: string }> }
  }
).Segmenter
const segmenter = Segmenter ? new Segmenter() : undefined
const graphemes = (text: string) =>
  segmenter ? Array.from(segmenter.segment(text), (part) => part.segment) : [...text]

// Clip text to a cell budget, keeping one cell for the ellipsis and never splitting a grapheme.
const clipText = (text: string, max: number): string => {
  if (max <= 0) return ""
  if (cellWidth(text) <= max) return text
  if (max === 1) return "…"
  let result = ""
  let width = 0
  for (const part of graphemes(text)) {
    const next = cellWidth(part)
    if (width + next > max - 1) break
    result += part
    width += next
  }
  return `${result}…`
}

const padCells = (text: string, width: number) => text + " ".repeat(Math.max(0, width - cellWidth(text)))

const clipPart = (part: Part, max: number): Part[] => {
  // Notices end with their useful duration ("retry 4m", "credit 30m"). Show that token alone; a prefix
  // such as "cre…" says nothing, so hide the notice when even the duration does not fit.
  if (max < 2) return []
  if (cellWidth(part.text) <= max) return [part]
  const tail = part.text.split(/\s+/).at(-1) ?? ""
  return tail && cellWidth(tail) <= max ? [{ ...part, text: tail }] : []
}

// Provider labels are usually short, but scoped windows carry a model display name. Collapse whitespace
// (including newlines) so no label can break the one-line footer; a blank label falls back to "?".
const displayLabel = (label: string) => label.replace(/\s+/g, " ").trim() || "?"

const shortLabel = (label: string): string => {
  const normalized = displayLabel(label)
  const known = Object.hasOwn(SHORT, normalized) ? SHORT[normalized] : undefined
  if (known) return known
  return clipText(normalized.split(" ")[0] ?? "", 8)
}

// Progressively simpler layouts for the one-line footer. The first one that fits the measured width wins.
type WindowView = { label: string; short: string; percent: number; resetsAt: number | null; eta?: string; fg: string }
type WindowStyle = { bar: number; eta: boolean; sep: string }
const FOOTER_STYLES: readonly WindowStyle[] = [
  { bar: BAR_WIDTH, eta: true, sep: "  ·  " },
  { bar: 8, eta: true, sep: " · " },
  { bar: 6, eta: true, sep: " · " },
  { bar: 4, eta: true, sep: " · " },
  { bar: 0, eta: true, sep: " · " },
  { bar: 0, eta: false, sep: " · " },
]

const Parts = (parts: Part[]) =>
  parts.map((part) => (
    <text fg={part.fg} bg={part.bg}>
      {part.text}
    </text>
  ))

function eta(resetsAt: number | null, now = Date.now()): string {
  if (resetsAt === null) return "unknown"
  const minutes = Math.max(0, Math.round((resetsAt - now) / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}d${hours}h`
  return hours > 0 ? `${hours}h${String(minutes % 60).padStart(2, "0")}m` : `${minutes}m`
}

// Shown while a provider is rate limited: when its data is from and how long until it is asked again.
// The compact form is for the footer, where every column counts; once the retry time has passed the note
// disappears instead of staying forever.
function limitNote(service: QuotaService, now: number, compact = false): string | undefined {
  if (service.retryAt === undefined || service.retryAt <= now) return undefined
  if (compact) return `retry ${eta(service.retryAt, now)}`
  const parts = [service.fetchedAt === undefined ? "no data" : `data from ${clock.format(service.fetchedAt)}`]
  parts.push(`retry in ${eta(service.retryAt, now)}`)
  return parts.join(" · ")
}

// Errors from the client are tagged objects, not Error instances: String() gives "[object Error]".
function describe(error: unknown): string {
  const e = error as { message?: unknown; _tag?: unknown; type?: unknown }
  if (typeof e?.message === "string") return [e._tag, e.type, e.message].filter((x) => typeof x === "string").join(" ")
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

export default Plugin.define({
  id: "quota.tui",
  setup(context) {
    const [settings, updateSettings] = context.storage.store("settings", {
      initial: { show: true, resetAlertHours: 6 },
    })
    // Whether the sidebar block is mounted, i.e. the sidebar is open. Only the top line reads it.
    const [ui, updateUi] = context.storage.memory("ui", { initial: { sidebar: false } })
    // Older stores have no `show`; it counts as on.
    const showQuota = () => settings.show !== false
    // Normalise a persisted value once: a hand-edited "6" must mean the same in the alert and the dialog.
    const resetAlertHours = () => {
      const value = Number(settings.resetAlertHours)
      return Number.isFinite(value) && value >= 0 ? Math.min(value, MAX_ALERT_HOURS) : 0
    }
    const [state, updateState] = context.storage.memory("state", {
      initial: { services: [] as QuotaService[], fetchedAt: {} as Record<string, number>, now: Date.now() },
    })

    // Newer answers replace the service of the same name; the others keep their last data.
    const merge = (services: QuotaService[], providerIds: string[]) =>
      updateState((draft) => {
        draft.services = [...state.services.filter((old) => !services.some((s) => s.name === old.name)), ...services]
        draft.fetchedAt = { ...state.fetchedAt, ...Object.fromEntries(providerIds.map((id) => [id, Date.now()])) }
      })

    const inflight = new Set<string>()
    // Asks only for the service of one model provider (the current model's by default), and not before its data
    // is older than TTL_MS or while the service says it is rate limited.
    const refresh = async (providerId = modelRef().provider) => {
      if (!providerId || inflight.has(providerId)) return
      if (Date.now() - (state.fetchedAt[providerId] ?? 0) < TTL_MS) return
      const known = state.services.find((s) => s.providers.includes(providerId))
      if (known?.retryAt !== undefined && known.retryAt > Date.now()) return
      inflight.add(providerId)
      try {
        const { services } = await context.client.rpc(Quota).usage({ providers: [providerId] })
        merge(services, [providerId])
      } catch {
        // The footer stays as it was; /quota shows errors.
      } finally {
        inflight.delete(providerId)
      }
    }

    // The model's provider id and model id, read defensively as the selected-model shape is not documented.
    const modelRef = () => {
      const selected = context.ui.model.current() as any
      return {
        provider: String(selected?.providerID ?? selected?.provider?.id ?? selected?.provider ?? ""),
        model: String(selected?.modelID ?? selected?.id ?? ""),
        name: String(selected?.name ?? ""),
      }
    }

    // Theme colors are RGBA objects whose channels are 0-255 (or 0-1); convert them to "#rrggbb".
    const hex = (value: unknown): string | undefined => {
      if (typeof value === "string") return value
      const buffer = (value as any)?.buffer
      if (!buffer) return undefined
      const channels = [buffer[0], buffer[1], buffer[2]] as number[]
      if (channels.some((channel) => typeof channel !== "number")) return undefined
      const scale = Math.max(...channels) <= 1 ? 255 : 1
      return "#" + channels.map((channel) => Math.round(channel * scale).toString(16).padStart(2, "0")).join("")
    }
    const themed = (path: string[], fallback: string): string => {
      let value: any = context.theme
      for (const key of path) value = value?.[key]
      return hex(value) ?? fallback
    }
    const mix = (a: string, b: string): string => {
      const channel = (color: string, index: number) => parseInt(color.slice(1 + index * 2, 3 + index * 2), 16)
      return "#" + [0, 1, 2].map((i) => Math.round((channel(a, i) + channel(b, i)) / 2).toString(16).padStart(2, "0")).join("")
    }
    const feedback = (name: keyof typeof FEEDBACK_FALLBACK) => themed(["text", "feedback", name, "base"], FEEDBACK_FALLBACK[name])
    // Color of a window by used percent; the step between warning and error is a blend of the two.
    const colorFor = (percent: number) =>
      percent >= DANGER_AT
        ? feedback("error")
        : percent >= HIGH_AT
          ? mix(feedback("warning"), feedback("error"))
          : percent >= WARNING_AT
            ? feedback("warning")
            : feedback("success")
    const textColor = () => themed(["text", "base"], "#ffffff")
    const mutedColor = () => themed(["text", "muted"], "#8a8a8a")
    const trackColor = () => themed(["background", "raised", "max"], "#4a4a4a")

    // "32%" centered in the bar width, drawn white over a gray track with the used part filled in the level color.
    // The label is clipped to the bar so an unexpected 1000% cannot make the padding negative.
    const barParts = (percent: number, width = BAR_WIDTH): Part[] => {
      const value = Number.isFinite(percent) ? percent : 0
      const label = `${Math.round(value)}%`.slice(0, Math.max(0, width))
      const padded = " ".repeat(Math.max(0, Math.floor((width - label.length) / 2))) + label
      const text = padded.padEnd(width).slice(0, width)
      const filled = Math.max(0, Math.min(width, Math.round((Math.max(0, value) / 100) * width)))
      return [
        { text: text.slice(0, filled), fg: textColor(), bg: colorFor(value) },
        { text: text.slice(filled), fg: textColor(), bg: trackColor() },
      ].filter((part) => part.text.length > 0)
    }

    const currentService = (): QuotaService | undefined => {
      const { provider } = modelRef()
      return state.services.find((s) => s.providers.includes(provider))
    }

    // A window for one model (e.g. "Fable") shows when the selected model's id or name contains it, any case.
    // Non-finite usage is unavailable, never a healthy-looking 0%.
    const visibleWindows = (service: QuotaService) => {
      const { model, name } = modelRef()
      const selected = `${model} ${name}`.toLowerCase()
      return service.windows.filter(
        (w) =>
          Number.isFinite(w.usedPercent) &&
          w.usedPercent >= 0 &&
          (!w.scoped || selected.includes(displayLabel(w.label).toLowerCase())),
      )
    }

    const windowViews = (service: QuotaService): WindowView[] => {
      const views = visibleWindows(service).map((w) => {
        const percent = w.usedPercent
        return {
          label: displayLabel(w.label),
          short: shortLabel(w.label),
          percent,
          resetsAt: w.resetsAt,
          eta: w.resetsAt === null ? undefined : eta(w.resetsAt, state.now),
          fg: colorFor(percent),
        }
      })
      // Two scoped labels can share their first word (e.g. two "Claude" models). Keep enough of the
      // full label to tell them apart when that happens.
      const counts = new Map<string, number>()
      for (const view of views) counts.set(view.short, (counts.get(view.short) ?? 0) + 1)
      for (const view of views) {
        if ((counts.get(view.short) ?? 0) > 1) view.short = clipText(view.label, 16)
      }
      return views
    }

    const resetAlert = (service: QuotaService, now: number): { full: Part; short: Part } | undefined => {
      const hours = resetAlertHours()
      if (hours <= 0) return undefined
      const alertMs = hours * 3_600_000
      if (!Number.isFinite(alertMs)) return undefined
      const next = service.resetExpiries?.find((ms) => ms > now)
      if (next === undefined || next - now >= alertMs) return undefined
      const time = eta(next, now)
      return {
        full: { text: `reset credit ${time}`, fg: feedback("warning") },
        short: { text: `credit ${time}`, fg: feedback("warning") },
      }
    }

    const extraParts = (service: QuotaService): { alert?: { full: Part; short: Part }; note?: Part } => {
      const noteText = limitNote(service, state.now, true)
      return {
        alert: resetAlert(service, state.now),
        note: noteText ? { text: noteText, fg: feedback("warning") } : undefined,
      }
    }

    const windowParts = (windows: WindowView[], style: WindowStyle): Part[] => {
      const parts: Part[] = [{ text: FOOTER_LEAD, fg: mutedColor() }]
      windows.forEach((w, index) => {
        if (index > 0) parts.push({ text: style.sep, fg: mutedColor() })
        if (style.bar > 0) {
          parts.push({ text: `${w.short} `, fg: w.fg }, ...barParts(w.percent, style.bar))
          if (style.eta && w.eta) parts.push({ text: ` ${w.eta}`, fg: w.fg })
          return
        }
        parts.push({ text: `${w.short} ${Math.round(w.percent)}%`, fg: w.fg })
        if (style.eta && w.eta) parts.push({ text: ` ${w.eta}`, fg: w.fg })
      })
      return parts
    }

    const withExtras = (body: Part[], extras: Part[], sep: string): Part[] => {
      const parts = [...body]
      for (const extra of extras) {
        if (parts.length > 0) parts.push({ text: sep, fg: mutedColor() })
        parts.push(extra)
      }
      return parts
    }

    const textWidth = (parts: Part[]) => parts.reduce((total, part) => total + cellWidth(part.text), 0)

    // Quota of the current conversation's model: only the windows the user enabled, nothing when unknown or failing.
    // Each window is drawn in a single level color (name, bar and reset time) so it reads as one unit.
    // The available width is measured by the slot box; the richest layout that fits on one line wins.
    const footerParts = (width: number): Part[] => {
      // With the sidebar open the same data is shown there, so the top line steps aside.
      if (width <= 0 || !showQuota() || ui.sidebar) return []
      const service = currentService()
      // A rate limited service still shows its last data (or just the wait); any other error shows nothing.
      if (!service || (service.error && service.retryAt === undefined)) return []
      const windows = windowViews(service)
      const { alert, note } = extraParts(service)
      if (windows.length === 0 && !alert && !note) return []
      // One spare cell absorbs terminal cell rounding; the box itself has no padding or border.
      const available = Math.max(0, width - 1)
      const fits = (parts: Part[]) => textWidth(parts) <= available

      // Truncation keeps the most used window: a nearly exhausted weekly quota must not hide behind a
      // freshly reset 5h one. Full layouts keep the provider's order.
      const ranked = [...windows].sort((a, b) => {
        const byPercent = b.percent - a.percent
        if (byPercent !== 0) return byPercent
        const left = a.resetsAt ?? Infinity
        const right = b.resetsAt ?? Infinity
        return left === right ? 0 : left < right ? -1 : 1
      })
      const subset = (count: number) => {
        const keep = new Set(ranked.slice(0, count))
        return windows.filter((w) => keep.has(w))
      }
      const attempt = (body: WindowView[], extras: Part[]): Part[] | undefined => {
        for (const style of FOOTER_STYLES) {
          const candidate = withExtras(windowParts(body, style), extras, style.sep)
          if (fits(candidate)) return candidate
        }
        return undefined
      }
      const sizes = Array.from({ length: windows.length }, (_, index) => windows.length - index)

      // An expiring reset credit is time sensitive, so it wins over window count and is shown alone when
      // no window fits. The compact rate-limit note is the first thing to drop. A shortened alert keeps a
      // long scoped label visible in the same line.
      if (alert) {
        for (const count of sizes) {
          const body = subset(count)
          const candidate =
            (note ? attempt(body, [alert.full, note]) : undefined) ??
            attempt(body, [alert.full]) ??
            attempt(body, [alert.short])
          if (candidate) return candidate
        }
        // A long top label can still be too wide as a group. Keep the most used percentage bare before
        // falling back to a lower-ranked labelled window or the alert alone.
        const topWindow = ranked[0]
        if (topWindow) {
          const bare = withExtras(
            [
              { text: FOOTER_LEAD, fg: mutedColor() },
              { text: `${Math.round(topWindow.percent)}%`, fg: topWindow.fg },
            ],
            [alert.short],
            " · ",
          )
          if (fits(bare)) return bare
        }
        for (const window of ranked) {
          const candidate = attempt([window], [alert.short])
          if (candidate) return candidate
        }
        if (fits([alert.full])) return [alert.full]
        if (fits([alert.short])) return [alert.short]
      }

      // Without an alert, usage wins over the rate-limit note; the note still gets the first chance.
      for (const count of sizes) {
        const body = subset(count)
        const candidate = attempt(body, note ? [note] : []) ?? attempt(body, [])
        if (candidate) return candidate
      }

      // Last resort: the most used window and finally its percentage, before a clipped warning.
      const top = ranked[0]
      if (top) {
        for (const label of [`${top.short} ${Math.round(top.percent)}%`, `${Math.round(top.percent)}%`]) {
          const candidate: Part[] = [{ text: ` ${label}`, fg: top.fg }]
          if (fits(candidate)) return candidate
        }
      }
      if (alert) {
        const clippedShort = clipPart(alert.short, available)
        if (clippedShort.length > 0) return clippedShort
        const clipped = clipPart(alert.full, available)
        if (clipped.length > 0) return clipped
      }
      if (note) {
        const clipped = clipPart(note, available)
        if (clipped.length > 0) return clipped
      }
      return []
    }

    // One provider's block: the title in the text color so it stands out, then each window in its level color.
    // Elements can only be created while rendering, so this is called from inside a render callback.
    const serviceBlock = (service: QuotaService, labelWidth: number, etaWidth: number, compact = false, now = state.now) => {
      const alert = resetAlert(service, now)
      const note = limitNote(service, now)
      return (
        <box flexDirection="column">
          <text fg={textColor()}>{service.name}</text>
          {service.error ? <text fg={feedback("error")}>{`  error: ${service.error}`}</text> : null}
          {alert ? <text fg={feedback("warning")}>{`  ${alert.full.text}`}</text> : null}
          {note ? <text fg={feedback("warning")}>{`  ${note}`}</text> : null}
          {service.windows.map((w) => {
            const fg = colorFor(w.usedPercent)
            const time = eta(w.resetsAt).padStart(etaWidth)
            return (
              <box flexDirection="row">
                {Parts([
                  { text: `  ${padCells(displayLabel(w.label), labelWidth)}  `, fg },
                  ...barParts(w.usedPercent),
                  { text: compact ? ` ${time}` : `  reset ${time}`, fg },
                ])}
              </box>
            )
          })}
          {(service.notes ?? []).map((note) => (
            <text fg={textColor()}>{`  ${note}`}</text>
          ))}
        </box>
      )
    }

    // The sidebar: the current model's provider with the windows that apply to the selected model.
    const sidebarContent = () => {
      const service = currentService()
      if (!service) return null
      const windows = visibleWindows(service)
      const labelWidth = Math.max(0, ...windows.map((w) => cellWidth(displayLabel(w.label))))
      // Reading state.now also makes the block re-render each minute, keeping the times current.
      const etaWidth = Math.max(0, ...windows.map((w) => cellWidth(eta(w.resetsAt, state.now))))
      return serviceBlock({ ...service, windows }, labelWidth, etaWidth, true)
    }

    // The /quota panel: same colors and bar as the footer. Titles use the bar's text color to stand out.
    const showPanel = (services: QuotaService[]) => {
      const windows = services.flatMap((service) => service.windows)
      // One set of column widths for every service so the columns line up across blocks.
      const labelWidth = Math.max(0, ...windows.map((w) => cellWidth(displayLabel(w.label))))
      const etaWidth = Math.max(0, ...windows.map((w) => cellWidth(eta(w.resetsAt))))
      const base = textColor()
      // Elements can only be created while the dialog renders, so the blocks are built inside this callback.
      const blocks = () => services.map((service) => serviceBlock(service, labelWidth, etaWidth, false, Date.now()))
      context.ui.dialog.show(() => (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1} gap={1}>
          <text fg={textColor()}>Quota (used)</text>
          {services.length === 0 ? (
            <text fg={base}>No credentials found for known providers (Claude, OpenAI, OpenCode Go).</text>
          ) : null}
          {blocks()}
        </box>
      ))
    }

    const configure = async () => {
      while (true) {
        const alertHours = resetAlertHours()
        const choice = await context.ui.dialog.select({
          title: "Quota footer",
          options: [
            { title: `${showQuota() ? "[x]" : "[ ]"} Show quota footer`, value: "show" },
            {
              title: `OpenAI reset-credit alert: ${alertHours > 0 ? `${alertHours}h` : "disabled"}`,
              value: "alert",
            },
            { title: "Done", value: "done" },
          ],
        })
        if (choice === undefined || choice === "done") return
        if (choice === "alert") {
          const answer = await context.ui.dialog.prompt({
            title: "Hours before a reset credit expires to show the alert (0 = disabled)",
            placeholder: String(alertHours),
          })
          if (answer === undefined) continue
          const hours = Number(answer)
          if (Number.isFinite(hours) && hours >= 0) await updateSettings((draft) => void (draft.resetAlertHours = hours))
          continue
        }
        if (choice === "show") await updateSettings((draft) => void (draft.show = !showQuota()))
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "quota.show",
          title: "Show quota",
          group: "Quota",
          palette: true,
          slash: { name: "quota" },
          run: async () => {
            try {
              // The one place that asks for every provider; the answer also refreshes the footer's data.
              const { services } = await context.client.rpc(Quota).usage({})
              merge(services, services.flatMap((s) => s.providers))
              showPanel(services)
            } catch (error) {
              await context.ui.dialog.alert({ title: "Quota", message: `error: ${describe(error)}` })
            }
          },
        },
        {
          id: "quota.footer",
          title: "Configure quota footer",
          group: "Quota",
          palette: true,
          slash: { name: "quota-footer" },
          run: async () => {
            await refresh()
            await configure()
          },
        },
      ],
    }))

    const Footer = () => {
      const [width, setWidth] = createSignal(0)
      return (
        <box
          flexDirection="row"
          flexWrap="no-wrap"
          overflow="hidden"
          width="100%"
          onSizeChange={function () {
            // Border-box width; this box has no padding or border.
            const next = this.width
            if (Number.isFinite(next) && next > 0 && next !== width()) setWidth(next)
          }}
        >
          {footerParts(width()).map((part) => (
            <text fg={part.fg} bg={part.bg} wrapMode="none" flexShrink={0}>
              {part.text}
            </text>
          ))}
        </box>
      )
    }

    const unregisterSlot = context.ui.slot({
      append: FOOTER_SLOT,
      // An empty box takes no row; the component measures the slot width before choosing a layout.
      render: () => <Footer />,
    })
    // This slot only renders while the sidebar is open, which is how the top line knows to step aside.
    // Registering the cleanup on mount (not on every render) stops the flag from accumulating callbacks.
    const Sidebar = () => {
      onMount(() => {
        updateUi((draft) => void (draft.sidebar = true))
        onCleanup(() => updateUi((draft) => void (draft.sidebar = false)))
      })
      return <box flexDirection="column">{sidebarContent()}</box>
    }
    const unregisterSidebar = context.ui.slot({
      append: "sidebar.content",
      render: () => <Sidebar />,
    })
    const stopEvents = context.data.on("session.execution.succeeded", () => void refresh())
    // Keeps the remaining times current between refreshes; it makes no network calls.
    const tick = setInterval(() => updateState((draft) => void (draft.now = Date.now())), 60_000)
    // A model switch can change the provider; refresh its quota without waiting for the next turn.
    // setup runs outside a Solid component, so own the effect explicitly and dispose it with the plugin.
    let disposeModelEffect: (() => void) | undefined
    createRoot((dispose) => {
      disposeModelEffect = dispose
      createEffect(
        on(
          () => modelRef().provider,
          (provider) => {
            if (provider) void refresh(provider)
          },
        ),
      )
    })
    void refresh()

    return () => {
      disposeModelEffect?.()
      clearInterval(tick)
      stopEvents()
      unregisterSlot?.()
      unregisterSidebar?.()
    }
  },
})
