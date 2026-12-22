import dgram from "node:dgram"

import { expect, test } from "@playwright/test"

// No browser here: lib/server-time runs in Node, under a hand-driven host clock.
test.skip(({ browserName }) => browserName !== "chromium", "Node only")

test("a host clock step does not shift /api/time", async () => {
  let wall = Date.UTC(2026, 0, 1)
  let mono = 1000
  // The host starts 3 s behind true time.
  let hostBehindMs = 3000

  const realNow = Date.now
  const realPerf = performance.now
  const realFetch = globalThis.fetch
  const realCreateSocket = dgram.createSocket
  Date.now = () => wall
  performance.now = () => mono
  // UDP is blocked, so the HTTP source answers with true time.
  dgram.createSocket = (() => ({
    once: () => {},
    close: () => {},
    send: (...args: unknown[]) =>
      (args[3] as (err: Error) => void)(new Error("blocked")),
  })) as unknown as typeof dgram.createSocket
  globalThis.fetch = async () =>
    new Response(`ts=${(wall + hostBehindMs) / 1000}\n`)

  try {
    const { getServerTime } = await import("../lib/server-time")
    expect((await getServerTime()).now).toBe(wall + 3000)

    // A minute on, the host's own time service steps its clock to true time.
    wall += 60_000 + 3000
    mono += 60_000
    hostBehindMs = 0
    expect((await getServerTime()).now).toBe(wall)
  } finally {
    Date.now = realNow
    performance.now = realPerf
    globalThis.fetch = realFetch
    dgram.createSocket = realCreateSocket
  }
})
