const { createHash, randomUUID } = require("node:crypto");
const {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");

const MANAGED_STAMP = /\n<!-- DEV Anywhere da-delegate sha256: ([a-f0-9]{64}) -->\n$/;

function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

function isManaged(text) {
  const stamp = MANAGED_STAMP.exec(text);
  return stamp !== null && digest(text.slice(0, stamp.index)) === stamp[1];
}

function syncSkill(directory, source, managedSource) {
  const skillDirectory = join(directory, "da-delegate");
  const directoryEntry = lstatSync(skillDirectory, { throwIfNoEntry: false });
  // A manual installer may own this directory through a symlink.
  if (directoryEntry && !directoryEntry.isDirectory()) return;
  const destination = join(skillDirectory, "SKILL.md");
  const entry = lstatSync(destination, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) return;
  if (entry) {
    const existing = readFileSync(destination, "utf8");
    if (existing === managedSource) return;
    if (existing !== source && !isManaged(existing)) return;
  }

  mkdirSync(skillDirectory, { recursive: true });
  const temporary = join(skillDirectory, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, managedSource, {
      flag: "wx",
      mode: entry ? entry.mode & 0o777 : 0o644,
    });
    if (entry) renameSync(temporary, destination);
    else linkSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function configDirectory(home, override, defaultName) {
  const directory = override?.trim();
  if (!directory) return join(home, defaultName);
  if (directory === "~") return home;
  return resolve(home, directory.replace(/^~[/\\]/, ""));
}

function installDelegationSkill() {
  const source = readFileSync(join(__dirname, "../dist/skills/da-delegate/SKILL.md"), "utf8");
  const managedSource = `${source}\n<!-- DEV Anywhere da-delegate sha256: ${digest(source)} -->\n`;
  const home = homedir();
  const directories = new Set([
    join(home, ".agents", "skills"), // Codex and Kimi Code
    join(configDirectory(home, process.env.CLAUDE_CONFIG_DIR, ".claude"), "skills"),
    join(configDirectory(home, process.env.CURSOR_CONFIG_DIR, ".cursor"), "skills"),
    join(home, ".gemini", "antigravity-cli", "skills"),
  ]);
  for (const directory of directories) {
    try {
      syncSkill(directory, source, managedSource);
    } catch (error) {
      if (error.code !== "EEXIST") {
        console.warn(`Could not install da-delegate in ${directory}: ${error.message}`);
      }
    }
  }
}

module.exports = { installDelegationSkill };
