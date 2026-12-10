# CapiGuard Theme Release Diff

Compare tracking signals before and after a storefront theme release. The CLI and GitHub Action read local files. They send no captures or telemetry, need no secrets, and install no npm dependencies. Requires Node.js 20 or newer.

## Capture the same page twice

Save the rendered HTML of the same product page before and after the release. Use the same region and banner choice both times. You can also use **Download Baseline (.json)** from a CapiGuard scan for the before file. To compare a server-fetched baseline, capture the after HTML the same way. Use browser DOM snapshots on both sides when measuring injected scripts.

Each HTML file can be up to 2,200,000 UTF-8 bytes. If your capture tool records conditions, use `<meta name="capiguard-region" content="US">`, `capiguard-page`, `capiguard-consent` or `capiguard-captured-at` (ISO timestamp). The diff reports conflicting page, region or consent labels as inconclusive. When labels are missing, verify those conditions yourself.

An inconclusive result explains missing evidence, such as a blocked page or raw Liquid. Public markup can show an ID or a second loader reference. Verify delivered events, deduplication and consent behavior in an actual test browser and the merchant's event tools.

## Run locally

From the package directory, try the included example. Its post-release capture keeps the GTM container, loses the visible GA4 ID and inline consent default, and includes a second Meta loader.

```sh
node bin/capiguard-audit.mjs inspect fixtures/before.html --format json > baseline.json
node bin/capiguard-audit.mjs diff baseline.json fixtures/after.html
node bin/capiguard-audit.mjs diff fixtures/before.html fixtures/after.html \
  --require-loader meta_pixel,consent_v2 --fail-on-regression --format json
```

The package also provides the `capiguard-audit` executable. To install from a downloaded package, run `npm install --global --offline --ignore-scripts ./capiguard-audit-1.0.0.tgz`. Use `--format md` for a developer ticket or handover receipt and `--format json` for the portable report. With `--github-summary`, the diff command also appends a short summary to the file designated by `GITHUB_STEP_SUMMARY`.

| Exit | Meaning |
| --- | --- |
| 0 | Report produced. Check its status, including `inconclusive` or an advisory regression. |
| 1 | `--fail-on-regression` was set and the report detected a regression. The report and requested summary are still written. |
| 2 | Bad arguments, unreadable file or unavailable summary destination. |

Removed Meta, GA4, GTM or Consent Mode v2 signals, replaced pixel IDs and newly duplicated Meta loaders are regression findings. Add loader requirements with `--require-loader`. A requirement guards a loader observed in the before capture. The default is advisory. Use `--fail-on-regression` to enforce the core and declared rules in CI. Supported loader IDs are `meta_pixel`, `ga4`, `gtm`, `consent_v2`, `gtag`, `shopify_web_pixels`, `tiktok`, `pinterest`, `snap` and `klaviyo`.

## GitHub Action (GitHub Marketplace)

Use `quicksilverlab/capiguard-audit` directly in your workflow (pin to `v1.0.0` or its immutable commit SHA):

```yaml
name: Theme release diff
on: workflow_dispatch
permissions:
  contents: read
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          ref: ${{ github.sha }}
          persist-credentials: false
      - uses: quicksilverlab/capiguard-audit@v1.0.0
        with:
          before_file: fixtures/before.html
          after_file: fixtures/after.html
          require_loaders: meta_pixel,consent_v2
          fail_on_regression: 'false'
```

You can also try the browser-local comparator without GitHub at https://capiguard.com/theme-diff.

### Offline / Vendored Usage

Vendor this package in `tools/capiguard-action/` in your repository. For a downloaded tarball, run the following from the repository root, review the extracted files, then commit them with your workflow.

```sh
mkdir -p tools/capiguard-action
tar -xzf capiguard-audit-1.0.0.tgz --strip-components=1 -C tools/capiguard-action
```

This runnable example pins checkout to its immutable v4.2.2 commit and selects the exact event commit for both the fixtures and the vendored Action. Run it manually to see the sample regression in the job summary. Replace the two example fixture paths with your own captures and set `fail_on_regression` when you are ready to enforce the check. [Checkout commit](https://github.com/actions/checkout/commit/11bd71901bbe5b1630ceea73d27597364c9af683)

```yaml
name: Theme release diff
on: workflow_dispatch
permissions:
  contents: read
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          ref: ${{ github.sha }}
          persist-credentials: false
      - uses: ./tools/capiguard-action
        with:
          before_file: tools/capiguard-action/fixtures/before.html
          after_file: tools/capiguard-action/fixtures/after.html
          require_loaders: meta_pixel,consent_v2
          fail_on_regression: 'false'
```

GitHub renders the summary for people with access to the run. It contains observed loader names and IDs. Keep captures within the repository's permitted audience and remove personal data before committing them.

## Verify the package

```sh
node test/diff.test.mjs
```
