# MinuteTab drop-in step

Runs only the tests a change affects and keeps quarantined flaky tests from failing your build. It authenticates with GitHub's own OIDC token, so there is no secret to add. If MinuteTab can't be reached within 10 seconds, your tests run as usual.

```yaml
permissions:
  id-token: write
  contents: read
steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
  - id: minutetab
    uses: DarthQach/minutetab-action@v1
    with:
      mode: select
  - id: tests
    if: steps.minutetab.outputs.skip != 'true'
    run: npm test -- ${{ steps.minutetab.outputs.targets }}
    continue-on-error: true
  - if: always()
    uses: DarthQach/minutetab-action@v1
    with:
      mode: report
      junit: reports/**/*.xml
      outcome: ${{ steps.tests.outcome }}
```

Map paths to tests in `.github/minutetab.yml` (a `.github/agenttab.yml` from before the rename still works):

```yaml
map:
  - paths: src/billing/**
    tests: tests/billing
  - paths: src/checkout/**
    tests: tests/checkout tests/e2e/checkout.spec.ts
```

A change outside every mapped path runs all tests; docs-only changes skip tests (docs patterns are set in MinuteTab › Settings). Remove `continue-on-error` if you don't use quarantine. Turn the fixes on in MinuteTab › Fixes (Team plan).
