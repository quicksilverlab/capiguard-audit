import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareFixtures, extractHtmlObservations, formatDiffTicketMd, formatJobSummaryMd,
} from "../src/diff.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "bin/capiguard-audit.mjs");
const beforePath = join(root, "fixtures/before.html");
const afterPath = join(root, "fixtures/after.html");
const [before, afterTheme] = await Promise.all([readFile(beforePath, "utf8"), readFile(afterPath, "utf8")]);
const temp = await mkdtemp(join(tmpdir(), "capiguard-audit-"));
after(() => rm(temp, { recursive: true, force: true }));

function run(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
}

test("identical fixtures have exactly zero changes, even with an absent requirement", () => {
  const result = compareFixtures(before, before, { requireLoaders: ["tiktok"] });
  assert.equal(result.schemaVersion, "1.0");
  assert.equal(result.status, "unchanged");
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.regressions, []);
  assert.ok(result.unchanged.length > 0);
  assert.equal(run(["diff", beforePath, beforePath, "--fail-on-regression"]).status, 0);
});

for (const [label, html] of Object.entries({
  empty: "",
  short: "<html><title>Page unavailable</title></html>",
  challenge: "<html><title>Just a moment...</title><body>" + "Checking your browser. ".repeat(20) + "</body></html>",
  unavailable: "<html><title>404 Not Found</title><body>" + "The requested page is unavailable. ".repeat(10) + "</body></html>",
  featureless: "<html><title>Welcome</title><body><p>" + "Our team is updating this page. ".repeat(10) + "</p></body></html>",
  liquid: "{% section 'header' %}\n{% for product in collection.products %}\n{{ product.title }}\n{% endfor %}\n".repeat(4),
})) {
  test(label + " input is inconclusive on either side", () => {
    for (const [a, b] of [[html, before], [before, html]]) {
      const result = compareFixtures(a, b, { requireLoaders: ["meta_pixel"] });
      assert.equal(result.status, "inconclusive");
      assert.deepEqual(result.regressions, []);
      assert.match(formatJobSummaryMd(result), /inconclusive/i);
      assert.match(formatDiffTicketMd(result), /capture|evidence|rendered/i);
    }
  });
}

test("missing GA4, consent default and newly duplicated Meta loader appear in the report", () => {
  const result = compareFixtures(before, afterTheme);
  assert.equal(result.status, "regression");
  assert.match(result.regressions.join(" "), /GA4/i);
  assert.match(result.regressions.join(" "), /consent/i);
  assert.match(result.regressions.join(" "), /duplicat|fbevents/i);
  assert.match(result.unchanged.join(" "), /GTM-EXAMPLE/);
  assert.match(formatDiffTicketMd(result), /G-EXAMPLE123/);
});

test("changed Meta pixel identity is a regression with both IDs available", () => {
  const result = compareFixtures(before, before.replace("120000000000001", "120000000000002"));
  assert.equal(result.status, "regression");
  assert.match(result.removed.join(" "), /120000000000001/);
  assert.match(result.added.join(" "), /120000000000002/);
});

test("removing Meta and GTM from a recognizable product page identifies both lost signals", () => {
  const cleanTheme = before.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const result = compareFixtures(before, cleanTheme);
  assert.equal(result.status, "regression");
  assert.match(result.regressions.join(" "), /Meta Pixel/i);
  assert.match(result.regressions.join(" "), /GTM/i);
});

test("an older consent default and a Shopify Web Pixels manager do not imply v2 or duplicate Meta", () => {
  const changed = before.replace(/ad_user_data: 'denied', ad_personalization: 'denied'/, "functionality_storage: 'denied'")
    .replace("</head>", '<script src="/cdn/wpm/web-pixels-manager.js"></script></head>');
  const result = compareFixtures(before, changed);
  assert.match(result.regressions.join(" "), /consent/i);
  assert.doesNotMatch(result.regressions.join(" "), /duplicat/i);
  assert.match(result.added.join(" "), /shopify web pixels/i);
});

test("markup in an HTML comment cannot introduce a second active loader reference", () => {
  const commented = before.replace("</head>", '<!-- <script src="https://connect.facebook.net/en_US/fbevents.js"></script> --></head>');
  assert.equal(compareFixtures(before, commented).status, "unchanged");
});

test("additional vendor removal becomes a regression when declared", () => {
  const vendor = '<script src="https://static.klaviyo.com/onsite/js/EXAMPLE/klaviyo.js"></script>';
  const withVendor = before.replace("</head>", vendor + "</head>");
  const result = compareFixtures(withVendor, before, { requireLoaders: ["klaviyo"] });
  assert.equal(result.status, "regression");
  assert.match(result.regressions.join(" "), /klaviyo/i);
});

test("capture conditions differ: region mismatch is inconclusive", () => {
  const tagged = region => before.replace("</head>", '<meta name="capiguard-region" content="' + region + '"></head>');
  assert.equal(compareFixtures(tagged("US"), tagged("GB")).status, "inconclusive");
});

test("different Meta IDs alone do not prove duplicate loader insertions", () => {
  const secondId = before.replace("fbq('init', '120000000000001');", "fbq('init', '120000000000001'); fbq('init', '120000000000002');");
  assert.doesNotMatch(compareFixtures(before, secondId).regressions.join(" "), /duplicat|fbevents/i);
});

test("CLI inspect produces a portable baseline accepted by the standalone diff command", async () => {
  const inspected = run(["inspect", beforePath, "--format", "json"]);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.equal(JSON.parse(inspected.stdout).status, "ok");
  assert.doesNotMatch(inspected.stdout, /A waxed-canvas bag/);
  const baseline = join(temp, "baseline.json");
  await writeFile(baseline, inspected.stdout);
  const result = run(["diff", baseline, beforePath, "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "unchanged");
  assert.match(run(["inspect", beforePath]).stdout, /ticket/i);
});

test("CLI writes JSON and appends the job summary before enforcing the selected gate", async () => {
  const summary = join(temp, "step-summary");
  await writeFile(summary, "Earlier summary\n");
  const args = ["diff", beforePath, afterPath, "--format", "json", "--require-loader", "meta_pixel,consent_v2"];
  assert.equal(run(args).status, 0);
  const result = run([...args, "--fail-on-regression", "--github-summary"], { GITHUB_STEP_SUMMARY: summary });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "regression");
  const text = await readFile(summary, "utf8");
  assert.ok(text.startsWith("Earlier summary\n"));
  assert.ok(text.includes(formatJobSummaryMd(report).trimEnd()));
  assert.doesNotMatch(text, /Canvas field bag|<script>/);
});

test("inconclusive captures are advisory and malformed baselines never get a passing diff", async () => {
  const file = join(temp, "empty.html");
  await writeFile(file, "");
  const call = run(["diff", beforePath, file, "--format", "json", "--fail-on-regression"]);
  assert.equal(call.status, 0);
  assert.equal(JSON.parse(call.stdout).status, "inconclusive");
  for (const invalid of ["{", "{}", '{"schemaVersion":"9.9","observed":{}}']) {
    assert.equal(compareFixtures(invalid, before).status, "inconclusive");
  }
});

test("CLI usage and input errors return 2", () => {
  for (const args of [
    ["inspect", join(temp, "missing.html")],
    ["inspect", beforePath, "--format", "pdf"],
    ["inspect", beforePath, "--fail-on-regression"],
    ["diff", beforePath, afterPath, "--require-loader", "typo"],
    ["diff", beforePath, afterPath, "--github-summary"],
  ]) {
    assert.equal(run(args, { GITHUB_STEP_SUMMARY: "" }).status, 2, args.join(" "));
  }
});

test("the Action's actual composite step handles literal filenames and writes a failing summary", async () => {
  const action = await readFile(join(root, "action.yml"), "utf8");
  const script = action.split("      run: |\n")[1].trimEnd().replace(/^        /gm, "");
  const beforeFile = join(temp, "before ; literal $name.html");
  const summary = join(temp, "action-summary");
  await writeFile(beforeFile, before);
  const call = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTION_PATH: root, GITHUB_STEP_SUMMARY: summary,
      BEFORE_CAPTURE: beforeFile, AFTER_CAPTURE: afterPath, REQUIRED_LOADERS: "meta_pixel,consent_v2", FAIL_ON_REGRESSION: "true" },
  });
  assert.equal(call.status, 1, call.stderr);
  assert.match(await readFile(summary, "utf8"), /regression/i);
  assert.equal(call.stdout, "");
});

test("inspection reports limits of the HTML evidence", () => {
  const report = extractHtmlObservations(before, { inspectedAt: "2026-12-09T12:00:00.000Z" });
  assert.equal(report.ruleVersion, "2026.12.2");
  assert.ok(report.notObservableFromHtml.length > 0);
  assert.ok(report.verificationSteps.length > 0);
});

test("two fbevents.js bootstrap declarations within the same executable script change the loader count", () => {
  const bootstrap = "var f=document.createElement('script'); f.src='https://connect.facebook.net/en_US/fbevents.js';";
  const single = before.replace(/<script async src="https:\/\/connect.facebook.net[^"]*"><\/script>/, "<script>" + bootstrap + "</script>");
  const doubled = single.replace(bootstrap, bootstrap + bootstrap);
  assert.equal(extractHtmlObservations(single).observed.fbeventsLoaderCount, 1);
  assert.equal(extractHtmlObservations(doubled).observed.fbeventsLoaderCount, 2);
  assert.match(compareFixtures(single, doubled).regressions.join(" "), /additional Meta Pixel loader/i);
});

test("inert JSON-LD script examples and image preload hints never count as a loader or a pixel ID", () => {
  const inert = '<script type="application/ld+json">{"@type":"Product","description":"https://connect.facebook.net/en_US/fbevents.js G-EXAMPLE777"}</script>'
    + '<link rel="preload" as="image" href="https://www.facebook.com/tr?id=123000000000003">';
  assert.equal(compareFixtures(before, before.replace("</head>", inert + "</head>")).status, "unchanged");
});

test("a CAPI flag by itself is distinct from a second Meta loader declaration", () => {
  const withFlag = before.replace("</head>", '<script type="application/json">{"facebookCapiEnabled":false}</script></head>');
  const report = extractHtmlObservations(withFlag);
  assert.equal(report.observed.shopifyFacebookCapiEnabled, false);
  assert.equal(report.observed.hasShopifyFbChannel, false);
  assert.equal(compareFixtures(before, withFlag).status, "changed");
});

test("losing one of two GA4 and GTM IDs still identifies each removed ID", () => {
  const extra = before.replace("</head>", '<script>gtag("config","G-EXAMPLE777"); var container="GTM-SECOND";</script></head>');
  const diff = compareFixtures(extra, before);
  assert.equal(diff.status, "regression");
  assert.match(diff.regressions.join(" "), /GA4 ID removed: G-EXAMPLE777/);
  assert.match(diff.regressions.join(" "), /GTM ID removed: GTM-SECOND/);
});

test("a nested error heading overrides intact tracking scripts and storefront markup", () => {
  for (const phrase of ["Attention Required!", "Access Denied", "Page unavailable", "Just a moment…"]) {
    const errorPage = before.replace("<body>", "<body><div class='status'><p>" + phrase + "</p></div>");
    assert.equal(extractHtmlObservations(errorPage).status, "inconclusive");
    assert.equal(compareFixtures(before, errorPage).regressions.length, 0);
  }
});
