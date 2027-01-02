# Time

This code is public for reference and transparency only: using, copying, changing, hosting, sharing or selling it, or building on it, needs the copyright holder's written permission first, which you can ask for by opening an issue.

**The exact time, anywhere. Synchronized with the server to within the margin it shows, usually hundredths of a second.**

Time shows the precise, server-corrected current time, synchronized the same way NTP works, so it stays right even when the device you're viewing it on is set wrong. The whole site is one screen, greyscale and centred. Nothing to scroll, nothing to click, nothing to dismiss.

[![CI](https://github.com/dominikkoenitzer/Time/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dominikkoenitzer/Time/actions/workflows/ci.yml)
[![tests](https://img.shields.io/badge/tests-540%20passing-3178c6)](lib/time.test.ts)
![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6?logo=typescript&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4-38bdf8?logo=tailwindcss&logoColor=white)

**Live:** [time-izanagi.vercel.app](https://time-izanagi.vercel.app)

<img src="docs/screenshot.jpg" alt="Time: the synchronized clock" width="880" />

---

## Features

- **Synchronized, accurate time (the point of the site).** An NTP-style measurement samples the server several times and keeps the lowest round-trip sample, so the displayed time is corrected automatically and with nothing to click. It is right to within the margin shown under the clock, usually hundredths of a second and more on a slow connection.
- **Server-corrected time everywhere.** The displayed clock is drawn from the measured server offset, so it stays right even if the device it runs on is set wrong. The line under the clock says when it is still syncing, not synced, or running on a server time that could not be checked.
- **One screen, and nothing else.** One centred block in a single monospaced face: the clock, with the long date, ISO week, zone name and UTC offset registered to the clock's own edges rather than the screen's. No panels, no banners, no settings, and the page cannot scroll.
- **One gesture, and one colour.** The face assembles once and is then still. The colons dwell dark for the last 100ms of every second and return exactly on the tick, the way a station clock waits for the impulse from its master, and they are the only thing on the site that carries colour.
- **Named timezone, not just an offset.** The clock says "Central European Summer Time" and, opposite it, "UTC+02:00", read from the browser's own `Intl` data, so it follows the visitor in and out of summer time on its own.
- **No timezone data files.** The time is formatted client-side with the built-in `Intl` APIs. The server's only job is the `/api/time` endpoint, which checks its own clock against the NTP servers of Cloudflare, Google and `pool.ntp.org`, or against Cloudflare's HTTP trace when NTP is blocked. The browser itself asks only that endpoint.

## Tech stack

- [Next.js 16](https://nextjs.org) (App Router, Turbopack) and [React 19](https://react.dev)
- [TypeScript](https://www.typescriptlang.org)
- [Tailwind CSS v4](https://tailwindcss.com) (CSS-based config, no `tailwind.config`)
- [shadcn/ui](https://ui.shadcn.com) (`radix-maia` style) for the button primitive
- [bun](https://bun.sh) as the package manager and runtime

## Getting started

Requires [bun](https://bun.sh).

```bash
bun install        # install dependencies
bun run dev        # dev server at http://localhost:1000
```

### Scripts

| Script                 | What it does                          |
| ---------------------- | ------------------------------------- |
| `bun run dev`          | Start the dev server (port 1000)      |
| `bun run build`        | Production build                      |
| `bun run start`        | Serve the production build (port 1000) |
| `bun run typecheck`    | `tsc --noEmit`                        |
| `bun run lint`         | ESLint                                |
| `bun run format`       | Format `**/*.{ts,tsx}` with Prettier  |
| `bun run format:check` | Verify formatting without writing     |
| `bun run test`         | Vitest suite (`lib/`)                 |
| `bun run e2e`          | Playwright browser tests (`e2e/`)     |

> The tests cover the parts that are easy to get quietly wrong: the NTP offset
> maths (including that a sample's error is bounded by half the round trip, and
> that the lowest-latency sample wins rather than an average), timezone
> conversion, summer-time zone naming, and UTC offsets, whose sign convention
> is the opposite of `Date#getTimezoneOffset` and which are not always a whole
> number of hours.

### Configuration

The site needs no environment variables to run. One optional variable is supported:

| Variable               | Default                  | Purpose                                         |
| ---------------------- | ------------------------ | ----------------------------------------------- |
| `NEXT_PUBLIC_SITE_URL` | `https://time-izanagi.vercel.app`  | Absolute origin for metadata, sitemap and robots |

## Project structure

| Path                  | What lives there                                                        |
| --------------------- | ----------------------------------------------------------------------- |
| `app/`                | App Router routes, layout, metadata, sitemap, robots, OG image          |
| `app/api/time/`       | The one server endpoint. Returns NTP-disciplined true UTC for the sync check |
| `components/`         | UI: the clock (`clock.tsx`), the live tab title, the shadcn button      |
| `hooks/`              | Live-time ticking (`use-now.ts`)                                         |
| `lib/`                | Wall-clock and formatting helpers (`time.ts`), client clock sync (`clock-sync.ts`), server NTP discipline (`server-time.ts`), site config (`site.ts`) |
| `public/`             | Static assets                                                           |

## How synchronization works

Two layers keep the time honest. On the server, `lib/server-time.ts` disciplines the `/api/time` endpoint against public NTP servers (Cloudflare, Google, `pool.ntp.org`) over UDP, with an HTTP fallback, so the endpoint returns true UTC even if the host's own clock has drifted.

On the client, `lib/clock-sync.ts` samples that endpoint several times. It keeps the sample with the lowest round-trip time, compensates the server timestamp for half that round trip, and treats RTT/2 of the best sample plus half the server's own round trip to its time source as the accuracy bound. On a browser that rounds its clocks to steps of 100 ms the bound is two steps wider. The first answer corrects the clock at once and a quicker one refines it. A server time that could not be checked does not replace a checked one, unless the device clock has jumped forward since. Watchdogs re-measure when the wall-vs-monotonic baseline jumps (a manual clock change or sleep/wake), every 30 seconds after a failed measurement, once the result is five minutes old while the page is in view, or when the tab becomes visible again after the result goes stale.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, code-style notes, and the PR checklist. Security reports go through [SECURITY.md](SECURITY.md).

## License

© 2026 Time. **All rights reserved.** See [LICENSE](LICENSE).

This source is published for transparency and reference only. No license is granted to use, reuse, redistribute, or create derivative works from it. If you'd like to use part of it, please open an issue and ask.

## Author

Built and written by [@dominikkoenitzer](https://github.com/dominikkoenitzer).

