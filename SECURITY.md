# Security Policy

## Reporting a vulnerability

Please report security issues **privately**. Don't open a public GitHub issue for anything security-sensitive.

Open a [private security advisory](https://github.com/dominikkoenitzer/Time/security/advisories/new) on this repository.

Please include:

- a description of the issue and its impact,
- steps to reproduce (a URL, request, or minimal example), and
- any relevant logs, screenshots, or proof of concept.

## What to expect

- An acknowledgement of your report, typically within a few days.
- An assessment and, where applicable, a fix deployed to the live site.
- Credit for the report if you would like it, once the issue is resolved.

## Scope

This is a static, client-rendered website. It has a single server endpoint (`/api/time`) that returns the server's current time, with the offset, round trip (widened by the error an NTP server reports for its own clock) and source it was measured with (source `uncorrected`, offset and round trip 0, when no time server answers, or they disagree, and none was measured before; otherwise the last measurement, its round trip widened by its age), and nothing else; it stores no accounts and no personal data on a server, and nothing in the visitor's browser either.

Reports most relevant to this project include cross-site scripting, content-injection, dependency vulnerabilities, and anything that could mislead a visitor about the displayed time.
