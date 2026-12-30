import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8")

/** The media query under which html and body stop scrolling. */
const query = /@media ([^{]+)\{\s*html,\s*body\s*\{\s*overflow:\s*hidden/.exec(
  css
)?.[1]

/** A length from the query in CSS px; em and rem there mean the browser's own text size. */
function px(value: number, unit: string, text: number): number {
  return unit === "px" ? value : value * text
}

/** Whether the page clips at this viewport and text size. */
function clips(width: number, height: number, text: number): boolean {
  const limits = [
    ...query!.matchAll(/\(min-(width|height):\s*([\d.]+)(px|r?em)\)/g),
  ]
  expect(limits.length).toBeGreaterThan(0)
  return limits.every(([, side, value, unit]) => {
    const limit = px(Number(value), unit, text)
    return (side === "width" ? width : height) >= limit
  })
}

/** Where the last caption ends, in CSS px, from the classes in app/layout.tsx and components/clock.tsx. */
function textBottom(width: number, height: number, rem: number): number {
  const sm = width >= 40 * rem
  const md = width >= 48 * rem
  // text-[clamp(3rem,min(15vw,26svh),15rem)]
  const face = Math.min(
    Math.max(3 * rem, Math.min(0.15 * width, 0.26 * height)),
    15 * rem
  )
  // px-8 md:px-16 on main; the pairs and colons are inline blocks and wrap between them.
  const room = width - 2 * (md ? 4 : 2) * rem
  const pieces = [1.14, 0.57, 1.14, 0.57, 1.14].map((cells) => cells * face)
  let lines = 1
  let used = 0
  for (const piece of pieces) {
    if (used > 0 && used + piece > room) {
      lines++
      used = 0
    }
    used += piece
  }
  // Long made-up captions, 10px text (11px from sm) at line height 1.5 with 0.8em letters, wrapping in the room left.
  const size = sm ? 11 : 10
  const caption = (letters: number) =>
    1.5 * size * Math.ceil((letters * 0.8 * size) / room)
  // Stacked below sm with gap-y-1, one row from sm up; the week and offset are short.
  const top = sm ? caption(28) : caption(28) + 0.25 * rem + 1.5 * size
  const bottom = sm ? caption(40) : caption(40) + 0.25 * rem + 1.5 * size
  const gap = (sm ? 1.75 : 1) * rem
  // py-8, date row, face, zone row, then mt-1 and the sync caption.
  return (
    2 * rem + top + gap + lines * face + gap + bottom + 0.25 * rem + caption(28)
  )
}

// Browser text sizes and viewports, in CSS px; none taken from a real device.
const TEXT = [10, 12, 16, 20, 24, 28, 32, 40]
const VIEWPORTS = [
  [320, 256],
  [320, 300],
  [320, 400],
  [320, 480],
  [360, 500],
  [360, 640],
  [390, 844],
  [640, 420],
  [800, 450],
  [1024, 600],
  [1280, 720],
  [1440, 1000],
]

describe("the page that cannot scroll", () => {
  it("finds the media query that stops scrolling", () => {
    expect(query).toBeDefined()
  })

  it.each(TEXT)(
    "never hides a caption below the fold at a text size of %d px",
    (text) => {
      for (const [width, height] of VIEWPORTS) {
        if (!clips(width, height, text)) continue
        expect(
          textBottom(width, height, text),
          `${width} x ${height} at ${text} px`
        ).toBeLessThanOrEqual(height)
      }
    }
  )

  it("still stops scrolling at the usual text size where the clock fits", () => {
    expect(clips(360, 640, 16)).toBe(true)
    expect(clips(320, 400, 16)).toBe(true)
    expect(clips(320, 399, 16)).toBe(false)
  })
})

/** The stopped clock's font size in CSS px, from its class: a Tailwind step, or a min() that fits it to the room. */
function stoppedClockSize(classes: string, width: number, rem: number): number {
  const step = /(?:^| )text-([5-9])xl(?: |$)/.exec(classes)?.[1]
  const steps: Record<string, number> = { 5: 3, 6: 3.75, 7: 4.5, 8: 6, 9: 8 }
  if (step) return steps[step] * rem
  const fitted =
    /text-\[min\(([\d.]+)rem,calc\(\(100vw_-_([\d.]+)rem\)\/([\d.]+)\)\)\]/.exec(
      classes
    )
  expect(fitted, classes).not.toBeNull()
  const [cap, side, cells] = fitted!.slice(1).map(Number)
  return Math.min(cap * rem, (width - side * rem) / cells)
}

describe.each(["not-found", "error"])(
  "the stopped clock on the %s page",
  (page) => {
    const source = readFileSync(
      new URL(`../app/${page}.tsx`, import.meta.url),
      "utf8"
    )
    const classes =
      /aria-hidden="true"\s+className="([^"]+)"/.exec(source)?.[1] ?? ""

    it.each(TEXT)(
      "fits the window from 320 px up at a text size of %d px",
      (text) => {
        for (const width of [320, 360, 390, 640, 800, 1024, 1440]) {
          // Eight monospaced cells of 0.6em less 0.03em tracking, inside px-8 md:px-16 on main.
          const room = width - 2 * (width >= 48 * text ? 4 : 2) * text
          expect(
            8 * 0.57 * stoppedClockSize(classes, width, text),
            `${width} px at ${text} px`
          ).toBeLessThanOrEqual(room)
        }
      }
    )
  }
)
