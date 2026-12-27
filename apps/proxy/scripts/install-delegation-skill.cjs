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

const MANAGED_STAMP = /\n<!-- DEV Anywhere (da-delegate|da-subagent) sha256: ([a-f0-9]{64}) -->\n$/;

function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

function isManaged(text, name) {
  const stamp = MANAGED_STAMP.exec(text);
  return stamp !== null && stamp[1] === name && digest(text.slice(0, stamp.index)) === stamp[2];
}

function syncSkill(directory, name, source, managedSource) {
  const skillDirectory = join(directory, name);
  const directoryEntry = lstatSync(skillDirectory, { throwIfNoEntry: false });
  // A manual installer may own this directory through a symlink.
  if (directoryEntry && !directoryEntry.isDirectory()) return;
  const destination = join(skillDirectory, "SKILL.md");
  const entry = lstatSync(destination, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) return;
  if (entry) {
    const existing = readFileSync(destination, "utf8");
    if (existing === managedSource) return;
    if (existing !== source && !isManaged(existing, name)) return;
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
  const home = homedir();
  const directories = new Set([
    join(home, ".agents", "skills"), // Codex and Kimi Code
    join(configDirectory(home, process.env.CLAUDE_CONFIG_DIR, ".claude"), "skills"),
    join(configDirectory(home, process.env.CURSOR_CONFIG_DIR, ".cursor"), "skills"),
    join(home, ".gemini", "antigravity-cli", "skills"),
  ]);
  for (const name of ["da-delegate", "da-subagent"]) {
    let source;
    try {
      source = readFileSync(join(__dirname, "../dist/skills", name, "SKILL.md"), "utf8");
    } catch (error) {
      console.warn(`Could not read ${name}: ${error.message}`);
      continue;
    }
    const managedSource = `${source}\n<!-- DEV Anywhere ${name} sha256: ${digest(source)} -->\n`;
    for (const directory of directories) {
      try {
        syncSkill(directory, name, source, managedSource);
      } catch (error) {
        if (error.code !== "EEXIST") {
          console.warn(`Could not install ${name} in ${directory}: ${error.message}`);
        }
      }
    }
  }
}

module.exports = { installDelegationSkill };
