# Versioning and releases

`VERSION` is the single product-version source of truth. It starts at `1.0.0`,
matching the version already shown by the production UI. Release Please reads
Conventional Commits on `master`, opens a reviewable release PR, updates
`VERSION`, the checked-in Pages artifact's version labels, and the changelog.
Merging that PR creates a GitHub release and a `vX.Y.Z` tag; this workflow does
not deploy the app.

Use these commit prefixes so the next release gets the intended SemVer bump:

- `fix: ...` — patch, e.g. `1.0.0` → `1.0.1`
- `feat: ...` — minor, e.g. `1.0.0` → `1.1.0`
- `feat!: ...` or a `BREAKING CHANGE:` footer — major, e.g. `1.0.0` → `2.0.0`
- `docs: ...`, `chore: ...`, `test: ...`, and similar maintenance commits — no
  version bump unless marked as a breaking change

The initial bootstrap SHA prevents the existing commit history from being
released retroactively. Before the first release PR can be opened, enable
**Allow GitHub Actions to create and approve pull requests** in the repository's
Actions settings.
