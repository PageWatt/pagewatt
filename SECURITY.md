# Security

PageWatt runs AI jobs submitted by third parties in visitors' browsers and on contributors' computers.
This document explains how to report a security vulnerability.

## Reporting a vulnerability

Please **do not open a public issue**. Vulnerabilities can be reported privately through GitHub, under
**Security → Report a vulnerability** on this repository. Reports are answered within 3 working days, and the
reporter is informed of progress until the problem is fixed. Reporters are credited on request.

The following subjects are of particular interest:

- A way to run code in a contributor's browser or computer other than an approved runtime and a
  hash-pinned model (the job spec must never ship arbitrary code).
- A way for content to reach a device outside its privacy level (open, private fleet, fragmented,
  encrypted), or for a contributor to read more than that level allows.
- Anything that makes work run without the visitor's consent, in a hidden tab, or past the GPU cap.
- Forged receipts, credits or market orders; access to another organization's data or money.
- The desktop worker's local server (127.0.0.1:47213) answering anything other than its own page.

## Scope

The hosted service (`*.pagewatt.com`) and everything in this repository. Please test against your own
accounts and sites only, and do not disrupt the service or access other people's data.
Payments between buyers and sites take place outside PageWatt.
