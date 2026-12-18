import assert from "node:assert/strict";
import fs from "node:fs";

const readJson = (path) => JSON.parse(fs.readFileSync(path, "utf8"));

const rootPackage = readJson("package.json");
if (Object.keys(rootPackage.pnpm?.patchedDependencies ?? {}).length > 0) {
  const relayDockerfile = fs.readFileSync("apps/relay/Dockerfile", "utf8");
  const installIndex = relayDockerfile.search(/^RUN\s+pnpm\s+install\b/m);
  const patchesIndex = relayDockerfile.search(/^COPY\s+patches\/?\s+(?:\.\/)?patches\/?\s*$/m);
  assert.ok(
    patchesIndex >= 0 && installIndex > patchesIndex,
    "Relay Docker builds must copy patches before installing dependencies with patchedDependencies",
  );
}
const versionFiles = [
  "apps/proxy/package.json",
  "apps/relay/package.json",
  "apps/web/package.json",
  "packages/shared/package.json",
];

assert.match(rootPackage.version, /^\d+\.\d+\.\d+$/);
for (const path of versionFiles) {
  assert.equal(readJson(path).version, rootPackage.version, `${path} version drifted`);
}

const mainWorkflow = fs.readFileSync(".github/workflows/main.yml", "utf8");
const expectedCiNodeVersion = "22.22.2";
const assertPinnedCiNode = (workflow, path) => {
  const versions = [...workflow.matchAll(/node-version:\s*["']?([^\s"']+)/g)].map(
    ([, version]) => version,
  );
  assert.ok(versions.length > 0, `${path} must configure a Node runtime`);
  assert.deepEqual(
    [...new Set(versions)],
    [expectedCiNodeVersion],
    `${path} must not float across unverified Node patch releases`,
  );
};

assert.match(mainWorkflow, /name: Main Verification/);
assert.match(mainWorkflow, /group: main-verification-\$\{\{ github\.ref \}\}/);
assert.match(mainWorkflow, /cancel-in-progress: true/);
assert.equal(
  mainWorkflow.match(
    /if: \$\{\{ !contains\(github\.event\.head_commit\.message, '\[skip tests\]'\) \}\}/g,
  )?.length,
  2,
  "both Main Verification jobs must respect the explicit emergency test skip marker",
);
assert.match(mainWorkflow, /permissions:\s*\n\s*contents: read/);
assert.match(mainWorkflow, /uses: \.\/\.github\/workflows\/ci\.yml/);
assert.match(mainWorkflow, /RELEASE_DEEP_SCOPE=chaos RELEASE_DEEP_SKIP_FAST=1/);
assert.match(mainWorkflow, /Configure isolated local runtime/);
assert.match(mainWorkflow, /profiles: \{\}/);
assert.match(mainWorkflow, /relays: \{\}/);
assert.doesNotMatch(mainWorkflow, /ws:\/\/localhost:3100/);
assert.match(mainWorkflow, /~\/\.dev-anywhere/);
assert.match(mainWorkflow, /artifacts\/release-deep/);
assert.match(mainWorkflow, /include-hidden-files: true/);
assert.doesNotMatch(mainWorkflow, /verify-android|android-emulator-runner|pnpm test:mobile/);
assert.doesNotMatch(mainWorkflow, /release-please|release_created|Publish release artifacts/);
assert.doesNotMatch(mainWorkflow, /uses: \.\/\.github\/workflows\/release\.yml/);

const ciWorkflow = fs.readFileSync(".github/workflows/ci.yml", "utf8");
assertPinnedCiNode(ciWorkflow, ".github/workflows/ci.yml");
assertPinnedCiNode(mainWorkflow, ".github/workflows/main.yml");
assert.match(ciWorkflow, /pull_request:/);
assert.match(ciWorkflow, /workflow_call:/);
assert.match(ciWorkflow, /pnpm test/);
assert.match(ciWorkflow, /pnpm release:check/);
assert.match(ciWorkflow, /pnpm test:layout -- --workers=1 --max-failures=1 --reporter=line/);
assert.match(ciWorkflow, /pnpm test:pc -- --workers=1 --max-failures=1 --reporter=line/);
assert.match(ciWorkflow, /playwright install --with-deps chromium/);
assert.match(ciWorkflow, /browser-smoke:(?:.|\n)*?runs-on: ubuntu-22\.04/);
assert.match(ciWorkflow, /name: Upload browser diagnostics/);
assert.match(ciWorkflow, /uses: actions\/upload-artifact@v4/);
assert.match(ciWorkflow, /apps\/web\/test-results/);
assert.match(ciWorkflow, /suite: \[layout, pc\]/);
assert.match(ciWorkflow, /browser-smoke-\$\{\{ matrix.suite \}\}/);
assert.equal(ciWorkflow.match(/runs-on: macos-latest/g)?.length, 1);
assert.match(ciWorkflow, /os: \[ubuntu-latest, windows-latest\]/);
const mac = ciWorkflow.split("  macos-native:")[1].split("\n  verify:")[0];
assert.match(mac, /name: Native macOS acceptance/);
assert.match(mac, /timeout-minutes: 30/);
assert.doesNotMatch(mac, /continue-on-error/);
assert.equal(mac.match(/pnpm build/g)?.length, 1);
assert.match(mac, /Native system service \(macos-latest\)/);
for (const mode of ["daemon", "system"]) {
  assert.ok(mac.includes(`name: Native automatic update (macos-latest, ${mode})`));
  assert.ok(mac.includes(`scripts/verify-auto-update.ts --${mode}`));
}

const smokeCommon = fs.readFileSync("scripts/lib/smoke-common.sh", "utf8");
assert.match(smokeCommon, /pnpm --dir "\$root\/packages\/shared" run build/);
assert.match(smokeCommon, /shared-build\.log/);

const publishWorkflow = fs.readFileSync(".github/workflows/release.yml", "utf8");
assertPinnedCiNode(publishWorkflow, ".github/workflows/release.yml");
assert.match(publishWorkflow, /workflow_dispatch:/);
assert.match(publishWorkflow, /push:\s*\n\s*tags:\s*\n\s*- "v\*\.\*\.\*"/);
assert.doesNotMatch(publishWorkflow, /workflow_call:/);
assert.match(publishWorkflow, /provenance: false/);
assert.match(publishWorkflow, /sbom: false/);
assert.match(publishWorkflow, /type=raw,value=\$\{\{ needs\.resolve-release\.outputs\.tag \}\}/);
assert.match(publishWorkflow, /Ensure GitHub Release/);
assert.doesNotMatch(publishWorkflow, /\[skip tests\]/);
assert.match(publishWorkflow, /flavor: latest=false/);
assert.equal(
  publishWorkflow.match(/enable=\$\{\{ steps\.image\.outputs\.historical == 'false' \}\}/g)?.length,
  3,
);
assert.doesNotMatch(publishWorkflow, /npm view|gh release view/);
const verification = publishWorkflow
  .split("\n  verify-npm:")[1]
  .split("\n  ensure-github-release:")[0];
assert.match(verification, /publish-npm.result == 'skipped'/);
assert.match(verification, /npm-registry.mjs verify/);
assert.doesNotMatch(verification, /NPM_TOKEN|NODE_AUTH_TOKEN|pnpm |publish (proxy|relay)/);
assert.match(publishWorkflow, /needs: \[resolve-release, publish-images, verify-npm\]/);
assert.match(publishWorkflow, /needs.verify-npm.result == 'success'/);
assert.equal(publishWorkflow.match(/npm-registry.mjs publish (relay|proxy)/g)?.length, 2);

console.log(`release config test passed (${rootPackage.version})`);
