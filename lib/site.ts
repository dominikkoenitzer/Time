/** Absolute origin for metadata, sitemap and robots. */
export const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL ?? "https://time-izanagi.vercel.app"

export const SITE_NAME = "Time"

/** One title for the document, the social card and its alt text. */
export const SITE_TITLE = `${SITE_NAME}: the exact current time, anywhere`

export const SITE_DESCRIPTION =
  "The exact current time, from a clock that corrects itself against our server, usually to within hundredths of a second, and shows its margin."
