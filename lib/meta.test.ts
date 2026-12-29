import { describe, expect, it } from "vitest"

import manifest from "@/app/manifest"
import robots from "@/app/robots"
import sitemap from "@/app/sitemap"
import { SITE_NAME, SITE_URL } from "@/lib/site"

describe("what search engines and installers are told", () => {
  it("lets crawlers read the clock but not the time endpoint", () => {
    expect(robots()).toEqual({
      rules: { userAgent: "*", allow: "/", disallow: "/api/" },
      sitemap: `${SITE_URL}/sitemap.xml`,
    })
  })

  it("lists the one page there is, at the site's own address", () => {
    const pages = sitemap()

    expect(pages).toHaveLength(1)
    expect(pages[0].url).toBe(SITE_URL)
  })

  it("opens an installed copy on the clock, dark from the first frame", () => {
    const app = manifest()

    expect(app.name).toBe(SITE_NAME)
    expect(app.start_url).toBe("/")
    expect(app.background_color).toBe("#0a0a0a")
    expect(app.theme_color).toBe("#0a0a0a")
  })
})
