# Security

PageWatt runs other people's AI jobs in visitors' browsers and on contributors' computers, so security
reports matter a lot to us. Thank you for taking the time.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private reporting instead:
**Security → Report a vulnerability** on this repository. We answer within 3 working days and keep you
informed until it is fixed. We are glad to credit you once a fix is out, if you want.

Especially welcome:

- A way to run code in a contributor's browser or computer other than an approved runtime and a
  hash-pinned model (the job spec must never ship arbitrary code).
- A way for content to reach a device outside its privacy level (open, private fleet, fragmented,
  encrypted), or for a contributor to read more than that level allows.
- Anything that makes work run without the visitor's consent, in a hidden tab, or past the GPU cap.
- Forged receipts, credits or market orders; access to another organization's data or money.
- The desktop worker's local server (127.0.0.1:47213) answering anything other than its own page.

## Scope

The hosted service (`*.pagewatt.com`) and everything in this repository. Please test against your own
accounts and sites only, don't degrade the service for others, and never touch other people's data.
Payments run in Stripe test mode until launch: no real money is at stake.
