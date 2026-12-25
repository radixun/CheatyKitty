import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, constants, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { checkPackagedParser } from "./check-packaged-parser.mjs";

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const temporary = await mkdtemp(path.join(tmpdir(), "cheatykitty-parity-"));
const freshDist = path.join(temporary, "dist");
const extracted = path.join(temporary, "asar");
const application = process.argv.find(arg => arg.startsWith("--app="))?.slice(6) || "release/mac-arm64/CheatyKitty.app";
const resources = path.resolve(root, application, "Contents/Resources");
const asarPath = path.join(resources, "app.asar");

async function filesBelow(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => entry.isDirectory()
    ? filesBelow(path.join(directory, entry.name), path.join(prefix, entry.name))
    : [path.join(prefix, entry.name)]));
  return nested.flat().sort();
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function equalFiles(left, right, label) {
  const [a, b] = await Promise.all([readFile(left), readFile(right)]);
  if (!a.equals(b)) throw new Error(`${label} parity failed: ${digest(a)} != ${digest(b)}`);
  return digest(a);
}

try {
  await run(path.join(root, "node_modules/.bin/tsc"), ["--outDir", freshDist], { cwd: root });
  await run(path.join(root, "node_modules/.bin/asar"), ["extract", asarPath, extracted], { cwd: root });
  const compiledFiles = (await filesBelow(freshDist)).filter((file) => file.endsWith(".js"));
  const compiledHashes = [];
  for (const relative of compiledFiles) {
    const fresh = path.join(freshDist, relative);
    const current = path.join(root, "dist", relative);
    const packaged = path.join(extracted, "dist", relative);
    const hash = await equalFiles(fresh, current, `fresh/current dist ${relative}`);
    await equalFiles(fresh, packaged, `fresh/package ASAR ${relative}`);
    compiledHashes.push(`${relative}:${hash}`);
  }
  const rendererFiles = await filesBelow(path.join(root, "src/renderer"));
  for (const relative of rendererFiles) {
    const source = path.join(root, "src/renderer", relative);
    await equalFiles(source, path.join(root, "dist/renderer", relative), `renderer source/dist ${relative}`);
    await equalFiles(source, path.join(extracted, "dist/renderer", relative), `renderer source/package ${relative}`);
  }
  for (const relative of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    await equalFiles(path.join(root, relative), path.join(extracted, relative), `package surface ${relative}`);
  }
  const [sourcePackage, packagedPackage] = await Promise.all([
    readFile(path.join(root, "package.json"), "utf8").then(JSON.parse),
    readFile(path.join(extracted, "package.json"), "utf8").then(JSON.parse)
  ]);
  const runtimePackageKeys = ["name", "version", "private", "description", "author", "main", "license", "engines"];
  const expectedRuntimePackage = Object.fromEntries(runtimePackageKeys.map((key) => [key, sourcePackage[key]]));
  if (!isDeepStrictEqual(packagedPackage, expectedRuntimePackage)) throw new Error("The runtime metadata does not match the source package.");
  for (const { from, to } of sourcePackage.build.extraResources) {
    await equalFiles(path.join(root, from), path.join(resources, to), `Electron notice ${to}`);
  }
  const helperHashes = {};
  for (const helper of ["sck-capture", "vision-ocr"]) {
    const packaged = path.join(resources, "app.asar.unpacked/dist/native", helper);
    await access(packaged, constants.X_OK);
    helperHashes[helper] = await equalFiles(path.join(root, "dist/native", helper), packaged, `native helper ${helper}`);
  }
  if (!compiledFiles.includes("question-options.js")) throw new Error("The fresh build does not contain the parser.");
  const parserPath = path.join(extracted, "dist/question-options.js");
  const packagedParser = await readFile(parserPath);
  checkPackagedParser(await import(pathToFileURL(parserPath).href));
  const sourceFiles = [
    ...(await filesBelow(path.join(root, "src"))).map((file) => path.join("src", file)),
    ...(await filesBelow(path.join(root, "native"))).map((file) => path.join("native", file)),
    "package.json", "tsconfig.json"
  ].sort();
  const sourceTreeHash = createHash("sha256");
  for (const relative of sourceFiles) sourceTreeHash.update(relative).update("\0").update(await readFile(path.join(root, relative))).update("\0");
  const report = {
    status: "PASS", compiledFileCount: compiledFiles.length, rendererFileCount: rendererFiles.length,
    sourceTreeSha256: sourceTreeHash.digest("hex"), compiledSetSha256: digest(compiledHashes.join("\n")),
    packagedParserSha256: digest(packagedParser), helperSha256: helperHashes,
    parserBehavior: { labeledChoices: true, scatteredNoise: true, orderedChoices: true, visionReview: true, ocrConflictRejected: true }
  };
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(report));
  else console.log(`Source/dist/ASAR parity PASS: ${report.sourceTreeSha256}; packaged parser ${report.packagedParserSha256}`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
