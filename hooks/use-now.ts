"use client"

import * as React from "react"

import {
  correctedNowMs,
  ensureClockSync,
  subscribeDeviceClock,
} from "@/lib/clock-sync"

/**
 * The current server-corrected time, ticking at the beginning of every
 * second. Returns null until mounted so server and client HTML never
 * disagree.
 */
export function useNow(): Date | null {
  const [now, setNow] = React.useState<Date | null>(null)

  React.useEffect(() => {
    ensureClockSync()

    let timeout: number

    const tick = () => {
      const corrected = correctedNowMs()
      setNow(new Date(corrected))
      timeout = window.setTimeout(tick, 1000 - (corrected % 1000))
    }

    tick()
    // A new offset moves the face at once, not at the tick timed by the old one.
    const unsubscribe = subscribeDeviceClock(() => {
      window.clearTimeout(timeout)
      tick()
    })

    return () => {
      window.clearTimeout(timeout)
      unsubscribe()
    }
  }, [])

  return now
}
