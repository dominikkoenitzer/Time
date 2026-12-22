import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { LiveTitle } from "@/components/live-title"

const clock = vi.hoisted(() => ({ now: null as Date | null }))

// Runs the component outside React, with its effect fired at once.
vi.mock("react", () => ({ useEffect: (effect: () => void) => effect() }))
vi.mock("@/hooks/use-now", () => ({ useNow: () => clock.now }))

describe("LiveTitle", () => {
  const zone = process.env.TZ
  const page = { title: "Time" }

  beforeEach(() => {
    process.env.TZ = "Europe/Zurich"
    page.title = "Time"
    vi.stubGlobal("document", page)
  })

  afterEach(() => {
    process.env.TZ = zone
    vi.unstubAllGlobals()
  })

  it("puts the time in the tab title", () => {
    clock.now = new Date("2026-08-17T21:34:56.000Z")
    LiveTitle({ label: "Time" })

    expect(page.title).toBe("23:34:56 · Time")
  })

  it("leaves the title alone until the time is known", () => {
    clock.now = null
    LiveTitle({ label: "Time" })

    expect(page.title).toBe("Time")
  })
})
