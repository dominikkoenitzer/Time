import dgram from "node:dgram"

/**
 * Authoritative server time, disciplined against NTP.
 *
 * The host's own wall clock (`Date.now()`) cannot be trusted for a
 * clock-accuracy site: a serverless host or a dev machine can sit a second
 * or more off true time, which would make the site "correct" every visitor
 * toward the wrong moment. Instead we measure the offset between this host's
 * clock and a stratum-1-backed NTP server, cache it, and report
 * `Date.now() + offset` so the API always returns true UTC regardless of how
 * far the host clock has drifted.
 *
 * NTP is queried over UDP (sub-10ms accuracy). If UDP egress is blocked, we
 * fall back to Cloudflare's HTTP time beacon (tens-of-ms accuracy), and if
 * everything is unreachable we keep the last measurement while the host clock
 * has not been stepped, or else degrade to the raw host clock.
 */

const NTP_SERVERS = ["time.cloudflare.com", "time.google.com", "pool.ntp.org"]
const NTP_PORT = 123
const NTP_TIMEOUT_MS = 800
const HTTP_TIMEOUT_MS = 1200

// Clock readings are whole milliseconds, so two honest answers can sit this much further apart than their round trips allow.
const AGREEMENT_SLACK_MS = 10

// How long a measured offset is trusted before the next request re-measures.
// Host clocks drift slowly, so a few minutes keeps us accurate while making
// virtually every request a cache hit.
const REFRESH_AFTER_MS = 5 * 60_000

// After a failed lookup the last measurement, or else the host clock, is served this long before the next try.
const RETRY_AFTER_FAILURE_MS = 30_000

// Wall and monotonic time apart by more than this since a measurement means the host clock was stepped; ntpd steps from 128ms.
const STEP_TOLERANCE_MS = 100

// The most a host clock is taken to drift, 50 millionths, while a measurement is kept after a failed lookup.
const MAX_DRIFT = 50e-6

// Seconds between the NTP epoch (1900-01-01) and the Unix epoch (1970-01-01).
const NTP_UNIX_EPOCH_DIFF = 2_208_988_800

export interface ServerTime {
  /** True UTC in milliseconds: the host clock corrected by the measured offset. */
  now: number
  /** How far the host clock is from true time (negative = host is ahead). */
  offsetMs: number
  /** Round-trip to the time source for the winning measurement, widened by twice the error an NTP server reports for its own clock, and by the host's possible drift once a later lookup failed. */
  rttMs: number
  /** Where the offset came from: `ntp:<host>`, `http:cloudflare`, or `uncorrected`. */
  source: string
}

interface Offset {
  offsetMs: number
  rttMs: number
  at: number
  mono: number
  source: string
  /** When a lookup last failed while this earlier measurement was kept. */
  failedAt?: number
}

let cached: Offset | null = null
let inFlight: Promise<Offset> | null = null

// The 32-bit seconds of an NTP timestamp start again every 136 years, next in February 2036.
const NTP_ERA_MS = 2 ** 32 * 1000

// A server this unsure of its own clock would agree with every other answer, so its reply is not used.
const ROOT_ERROR_LIMIT_MS = 1000

/** Read a 64-bit NTP timestamp (seconds + 32-bit fraction) as Unix ms, in the era nearest `nearMs`. */
function readNtpTimestamp(buf: Buffer, offset: number, nearMs: number): number {
  const seconds = buf.readUInt32BE(offset)
  const fraction = buf.readUInt32BE(offset + 4)
  const ms =
    (seconds - NTP_UNIX_EPOCH_DIFF) * 1000 + (fraction * 1000) / 2 ** 32
  return ms + Math.round((nearMs - ms) / NTP_ERA_MS) * NTP_ERA_MS
}

/**
 * One NTP exchange. Resolves with the clock offset between the NTP server and
 * this host, latency-compensated with the standard four-timestamp formula:
 *
 *   offset = ((t2 − t1) + (t3 − t4)) / 2
 *
 * where t1/t4 are our send/receive times and t2/t3 are the server's
 * receive/transmit times. Asymmetric latency cancels to first order.
 */
function queryNtp(host: string): Promise<Offset> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4")
    const packet = Buffer.alloc(48)
    packet[0] = 0x1b // LI = 0, VN = 3, Mode = 3 (client)

    let t1 = Date.now()

    const timer = setTimeout(
      () => finish(() => reject(new Error(`NTP timeout (${host})`))),
      NTP_TIMEOUT_MS
    )

    function finish(cb: () => void) {
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // already closed
      }
      cb()
    }

    socket.once("message", (msg) => {
      const t4 = Date.now()
      const mono = performance.now()
      // A short packet would make the reads below throw inside this handler,
      // which is an uncaught exception rather than a rejected promise.
      if (msg.length < 48) {
        finish(() => reject(new Error(`short NTP packet (${host})`)))
        return
      }
      // A server that is not synchronised, or is turning us away with a
      // Kiss-o'-Death, answers with zeroed timestamps. Read literally that is
      // the NTP epoch, which would put the site in 1900 whenever it is the
      // only reply that comes back.
      const leap = msg[0] >> 6
      const mode = msg[0] & 0b111
      const stratum = msg[1]
      if (leap === 3 || mode !== 4 || stratum === 0 || stratum > 15) {
        finish(() =>
          reject(
            new Error(
              `unusable NTP reply (${host}): leap ${leap}, mode ${mode}, stratum ${stratum}`
            )
          )
        )
        return
      }
      if (msg.readUInt32BE(40) === 0) {
        finish(() =>
          reject(new Error(`empty NTP transmit timestamp (${host})`))
        )
        return
      }
      // The server's own error against its reference, root delay / 2 + root dispersion, in 16.16 seconds.
      const rootMs =
        ((msg.readUInt32BE(4) / 2 + msg.readUInt32BE(8)) * 1000) / 2 ** 16
      if (rootMs >= ROOT_ERROR_LIMIT_MS) {
        finish(() =>
          reject(
            new Error(
              `unsure NTP reply (${host}): ${Math.round(rootMs)} ms off at worst`
            )
          )
        )
        return
      }
      const t2 = readNtpTimestamp(msg, 32, t4) // server receive
      const t3 = readNtpTimestamp(msg, 40, t4) // server transmit
      finish(() =>
        resolve({
          offsetMs: (t2 - t1 + (t3 - t4)) / 2,
          rttMs: t4 - t1 - (t3 - t2) + 2 * rootMs,
          at: t4,
          mono,
          source: `ntp:${host}`,
        })
      )
    })

    socket.once("error", (err) => finish(() => reject(err)))

    socket.send(packet, NTP_PORT, host, (err) => {
      if (err) finish(() => reject(err))
      else t1 = Date.now() // stamp the send as close to the wire as possible
    })
  })
}

/** One request to Cloudflare's edge clock (`ts=` is Unix seconds, fractional). */
async function queryTrace(signal: AbortSignal): Promise<Offset> {
  const t1 = Date.now()
  const res = await fetch("https://www.cloudflare.com/cdn-cgi/trace", {
    cache: "no-store",
    signal,
  })
  const t4 = Date.now()
  const mono = performance.now()
  const text = await res.text()
  const match = text.match(/^ts=([\d.]+)/m)
  if (!match) throw new Error("no ts in cloudflare trace")

  const serverMs = parseFloat(match[1]) * 1000
  return {
    offsetMs: serverMs - (t1 + (t4 - t1) / 2),
    rttMs: t4 - t1,
    at: t4,
    mono,
    source: "http:cloudflare",
  }
}

/**
 * HTTP fallback, asked twice. The first request also pays for opening the
 * connection, all of it before the stamp, which would pull the midpoint off.
 * The second runs on the open connection. If it fails, the first answer stands.
 */
async function queryHttp(): Promise<Offset> {
  const signal = AbortSignal.timeout(HTTP_TIMEOUT_MS)
  const first = await queryTrace(signal)
  try {
    const second = await queryTrace(signal)
    return second.rttMs <= first.rttMs ? second : first
  } catch {
    return first
  }
}

/** Two answers agree when their offsets are no further apart than half of both round trips, plus the stamps' resolution. */
function agree(a: Offset, b: Offset): boolean {
  return (
    Math.abs(a.offsetMs - b.offsetMs) <=
    (a.rttMs + b.rttMs) / 2 + AGREEMENT_SLACK_MS
  )
}

function quickest(answers: Offset[]): Offset {
  return answers.reduce((a, b) => (b.rttMs < a.rttMs ? b : a))
}

/**
 * The NTP answers, each waited for at most NTP_TIMEOUT_MS. Two that lie within
 * the stamps' resolution of each other settle it, so one silent server does not
 * hold up the page; two that agree only by their wide margins do not.
 */
function askNtpServers(): Promise<Offset[]> {
  return new Promise((resolve) => {
    const answers: Offset[] = []
    const asked = NTP_SERVERS.map(async (host) => {
      const answer = await queryNtp(host).catch(() => null)
      if (!answer) return
      const settled = answers.some(
        (other) =>
          Math.abs(other.offsetMs - answer.offsetMs) <= AGREEMENT_SLACK_MS
      )
      answers.push(answer)
      if (settled) resolve([...answers])
    })
    void Promise.all(asked).then(() => resolve(answers))
  })
}

/**
 * Best available offset from the NTP servers that answer. One answer alone is
 * taken; of several, those that agree with the most others count, and when none
 * agree, the HTTP clock breaks the tie, and stands itself when it agrees with
 * more than one of them. With no NTP answer, HTTP alone.
 */
async function measureOffset(): Promise<Offset | null> {
  const ntp = await askNtpServers()
  if (ntp.length === 1) return ntp[0]
  // Only the answers that agree with the most others count, so a quick one cannot pass on a slow one's wide margin alone.
  const votes = ntp.map((a) => ntp.filter((b) => b !== a && agree(a, b)).length)
  const most = Math.max(0, ...votes)
  const agreed = ntp.filter((_, i) => most > 0 && votes[i] === most)
  if (agreed.length > 0) return quickest(agreed)

  let http: Offset
  try {
    http = await queryHttp()
  } catch {
    return null
  }
  if (ntp.length === 0) return http
  const backed = ntp.filter((a) => agree(a, http))
  // HTTP agreeing with more than one of the answers that disagree does not say which is right, so its own answer stands.
  if (backed.length > 1) return http
  return backed.length === 1 ? backed[0] : null
}

/** Whether the host clock was stepped since a measurement: wall and monotonic time no longer moved together. */
function steppedSince(offset: Offset): boolean {
  const age = Date.now() - offset.at
  return Math.abs(age - (performance.now() - offset.mono)) > STEP_TOLERANCE_MS
}

async function getOffset(): Promise<Offset> {
  if (cached) {
    const failed = cached.source === "uncorrected" || cached.failedAt != null
    const trustedFor = failed ? RETRY_AFTER_FAILURE_MS : REFRESH_AFTER_MS
    const age = Date.now() - (cached.failedAt ?? cached.at)
    if (age < trustedFor && !steppedSince(cached)) return cached
  }

  // Coalesce concurrent refreshes into a single measurement.
  if (!inFlight) {
    const last = cached
    inFlight = measureOffset()
      .then((result) => {
        if (result) return result
        // A failed lookup keeps a real measurement for as long as the host clock has not been stepped.
        if (last && last.source !== "uncorrected" && !steppedSince(last)) {
          return { ...last, failedAt: Date.now() }
        }
        return {
          offsetMs: 0,
          rttMs: 0,
          at: Date.now(),
          mono: performance.now(),
          source: "uncorrected",
        }
      })
      .finally(() => {
        inFlight = null
      })
  }

  cached = await inFlight
  return cached
}

/** Current true time and the diagnostics behind it. */
export async function getServerTime(): Promise<ServerTime> {
  const offset = await getOffset()
  // Half the round trip is the margin, so it grows by twice the drift since the measurement.
  const driftMs =
    offset.failedAt == null
      ? 0
      : 2 * MAX_DRIFT * (performance.now() - offset.mono)
  return {
    now: Date.now() + offset.offsetMs,
    offsetMs: offset.offsetMs,
    rttMs: offset.rttMs + driftMs,
    source: offset.source,
  }
}
