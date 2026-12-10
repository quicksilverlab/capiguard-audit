#!/usr/bin/env node
import { constants } from "node:fs";
import { appendFile, open } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  MAX_HTML_BYTES, SUPPORTED_LOADERS, compareFixtures, extractHtmlObservations,
  formatDeveloperTicketMd, formatDiffTicketMd, formatJobSummaryMd,
} from "../src/diff.mjs";

const help = `capiguard-audit — compare tracking signals in local rendered storefront HTML

  capiguard-audit inspect <capture.html> [--format md|json]
  capiguard-audit diff <before.html|baseline.json> <after.html> [--format md|json]
                      [--require-loader meta_pixel,consent_v2] [--fail-on-regression]
                      [--github-summary]

Markdown is the default. --github-summary appends to GITHUB_STEP_SUMMARY.
Exit codes: 0 report produced, 1 opted-in regression, 2 input or usage error.
`;

async function readCapture(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Supply a regular local capture file.");
    // Let the shared engine classify oversized captures, without reading unbounded files.
    const chunks = [];
    let remaining = MAX_HTML_BYTES + 1;
    while (remaining > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(remaining, 64 * 1024));
      const { bytesRead } = await file.read(buffer);
      if (!bytesRead) break;
      chunks.push(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await file.close();
  }
}

async function main([command, ...args]) {
  if (["--help", "-h"].includes(command)) {
    process.stdout.write(help);
    return 0;
  }
  if (command !== "inspect" && command !== "diff") throw new Error(help);
  const options = { format: { type: "string", default: "md" }, help: { type: "boolean", short: "h" } };
  if (command === "diff") {
    options["require-loader"] = { type: "string", multiple: true };
    options["fail-on-regression"] = { type: "boolean" };
    options["github-summary"] = { type: "boolean" };
  }
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  if (values.help) {
    process.stdout.write(help);
    return 0;
  }
  if (positionals.length !== (command === "diff" ? 2 : 1)) throw new Error(help);
  if (!["md", "json"].includes(values.format)) throw new Error("--format accepts md or json.");
  const requireLoaders = (values["require-loader"] || []).flatMap(arg => arg.split(",").map(s => s.trim()));
  if (requireLoaders.some(id => !SUPPORTED_LOADERS.includes(id))) {
    throw new Error("Supported --require-loader IDs: " + SUPPORTED_LOADERS.join(", "));
  }
  if (values["github-summary"] && !process.env.GITHUB_STEP_SUMMARY) {
    throw new Error("--github-summary requires GITHUB_STEP_SUMMARY to be set.");
  }

  const [before, after] = await Promise.all(positionals.map(readCapture));
  const report = command === "inspect"
    ? extractHtmlObservations(before, { inspectedAt: new Date().toISOString() })
    : compareFixtures(before, after, { requireLoaders });
  if (values["github-summary"]) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, formatJobSummaryMd(report).trimEnd() + "\n\n");
  }
  const output = values.format === "json"
    ? JSON.stringify(report, null, 2)
    : command === "inspect" ? formatDeveloperTicketMd(report) : formatDiffTicketMd(report);
  process.stdout.write(output.trimEnd() + "\n");
  return values["fail-on-regression"] && report.status === "regression" ? 1 : 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write("capiguard-audit: " + error.message + "\n");
  process.exitCode = 2;
}
