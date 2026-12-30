import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { LiveTitle } from "@/components/live-title"

const clock = vi.hoisted(() => ({ now: null as Date | null }))
const mounted = vi.hoisted(() => ({ deps: null as readonly unknown[] | null }))

// Runs the component outside React: like React, the effect fires on the first render and then only when a dependency changed.
vi.mock("react", () => ({
  useEffect: (effect: () => void, deps: readonly unknown[]) => {
    const last = mounted.deps
    mounted.deps = deps
    if (!last || deps.some((dep, i) => !Object.is(dep, last[i]))) effect()
  },
}))
vi.mock("@/hooks/use-now", () => ({ useNow: () => clock.now }))

describe("LiveTitle", () => {
  const page = { title: "Time" }

  beforeEach(() => {
    vi.stubEnv("TZ", "Europe/Zurich")
    page.title = "Time"
    mounted.deps = null
    vi.stubGlobal("document", page)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it("puts the time in the tab title", () => {
    clock.now = new Date("2026-08-17T21:34:56.000Z")
    LiveTitle({ label: "Time" })

    expect(page.title).toBe("23:34:56 · Time")
  })

  it("follows the time from one second to the next", () => {
    clock.now = new Date("2026-08-17T21:34:56.000Z")
    LiveTitle({ label: "Time" })
    clock.now = new Date("2026-08-17T21:34:57.000Z")
    LiveTitle({ label: "Time" })

    expect(page.title).toBe("23:34:57 · Time")
  })

  it("writes an hour before ten with two digits", () => {
    clock.now = new Date("2026-08-17T05:04:03.000Z")
    LiveTitle({ label: "Time" })

    expect(page.title).toBe("07:04:03 · Time")
  })

  it("leaves the title alone until the time is known", () => {
    clock.now = null
    LiveTitle({ label: "Time" })

    expect(page.title).toBe("Time")
  })
})
