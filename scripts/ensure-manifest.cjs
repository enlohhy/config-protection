const fs = require("node:fs");
const { spawnSync } = require("node:child_process");

if (fs.existsSync("manifest.json")) {
  process.exit(0);
}

const result = spawnSync("bun", ["x", "@ubiquity-os/plugin-manifest-tool@latest"], {
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (result.error) {
  console.error("manifest.json is missing and bun is not available to generate it.");
  process.exit(1);
}

process.exit(result.status ?? 1);
