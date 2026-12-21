# Contributing to PageWatt

This document explains how to report problems, propose changes and work on the code. Participation is subject to
the [code of conduct](CODE_OF_CONDUCT.md).

## Questions, problems and ideas

- Questions and ideas are discussed on the [forum](https://github.com/PageWatt/pagewatt/discussions).
- Reproducible problems are reported as [issues](https://github.com/PageWatt/pagewatt/issues/new/choose).
- Security vulnerabilities are reported privately, as described in [SECURITY.md](SECURITY.md).
- Requests about an account or personal data are sent through the [contact page](https://pagewatt.com/contact/),
  because issues and discussions are public.

## Setting up

The repository is a pnpm workspace written in TypeScript. It requires Node.js 22 or later and pnpm.

```sh
pnpm install
pnpm test        # all tests, with vitest
pnpm typecheck
```

The table in the [README](README.md#repository) describes each package. The platform runs locally with
`wrangler dev`, as explained in `apps/platform/README.md`. The Python library is tested with
`python -m unittest discover -s sdk/python/tests -t sdk/python`.

## Proposing a change

Small fixes can be sent directly as a pull request. For a larger change, a discussion on the forum beforehand
avoids work that cannot be merged.

A pull request should:

- address one subject and explain the reason for the change;
- include tests for new behavior, and pass `pnpm test` and `pnpm typecheck`;
- update the documentation in `apps/site/docs` when the behavior described there changes;
- avoid new dependencies where possible, since the runner has to remain small.

## Rules that apply to every change

The [principles](README.md#principles) of the project apply to all contributions. In particular:

- No work runs without the consent of the visitor, or in a hidden tab.
- Jobs remain declarative. They name an approved runtime and hashed model files, and never contain code.
- Data is sent only to the devices allowed by the privacy level of the job.
- No token, cryptocurrency or transferable credit is added.
- No personal data about visitors is collected.

A new preset is measured in the job bench (`bench/`) before it is added.

## License

Contributions are accepted under the [Apache License 2.0](LICENSE), which covers the repository.
