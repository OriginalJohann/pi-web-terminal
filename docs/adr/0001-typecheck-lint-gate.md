# The "no build step" rule means no build output, not no checks

We adopted the reference project's single-gate model for this package: one
documented check command that runs typecheck, then lint (warnings are
failures), then the integration suite — and CI/pre-commit enforce exactly
that. A future reader will otherwise either "fix" the typecheck stage away
as a build step, or assume the package still loads unverified TypeScript.

The extension entry still loads through pi's just-in-time TypeScript loader
— the gate produces no build output, emits nothing the product consumes, and
changes nothing about how pi discovers or loads the package. "No build
step" is refined, not dropped: *no build output*; verification is a gate.
