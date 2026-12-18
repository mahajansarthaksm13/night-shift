import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tool } from "@future-agi/omega-core";

const READ_LIMIT = 20_000;
const LIST_LIMIT = 300;
const HIDDEN = new Set(["node_modules", ".git"]);
const PROTECTED_FILES = new Set(["package-lock.json", "npm-shrinkwrap.json"]);
const CHANGELOG_NAMES = ["CHANGELOG.md", "HISTORY.md", "CHANGES.md", "changelog.md", "History.md", "RELEASES.md"];

/**
 * Resolves `path` inside `root`, refusing anything that escapes it or touches `.git` or
 * `node_modules`. Returns the absolute path and the path relative to `root`.
 */
export function insideRepo(root, path) {
  const absolute = resolve(root, String(path ?? "."));
  const rel = relative(root, absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path is outside the repository: ${path}`);
  const parts = rel.split(sep);
  if (parts.some((part) => HIDDEN.has(part))) throw new Error(`path is not editable: ${path}`);
  return { absolute, rel: parts.join("/") };
}

function listFiles(root, dir) {
  const start = insideRepo(root, dir);
  const found = [];
  const pending = [start.absolute];
  while (pending.length > 0 && found.length < LIST_LIMIT) {
    const current = pending.shift();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (HIDDEN.has(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else found.push(relative(root, full).split(sep).join("/"));
    }
  }
  return found.slice(0, LIST_LIMIT);
}

/** The first changelog the installed package ships, cut to a readable size. */
export function readChangelog(root, packageName) {
  const packageDir = join(root, "node_modules", ...packageName.split("/"));
  for (const name of CHANGELOG_NAMES) {
    const file = join(packageDir, name);
    if (existsSync(file)) return { file: `node_modules/${packageName}/${name}`, text: readFileSync(file, "utf8").slice(0, READ_LIMIT) };
  }
  return { file: null, text: "" };
}

/** File tools for the Upgrader's fixer agent, confined to the target repository. */
export function fixerTools(root, packageName, onWrite = () => {}) {
  return [
    tool({
      name: "list_files",
      description: "List files under a directory of the repository (node_modules and .git are skipped).",
      inputSchema: { dir: "string" },
      execute: ({ dir }) => ({ files: listFiles(root, dir) })
    }),
    tool({
      name: "read_file",
      description: "Read a text file of the repository.",
      inputSchema: { path: "string" },
      execute: ({ path }) => {
        const { absolute, rel } = insideRepo(root, path);
        if (!existsSync(absolute) || !statSync(absolute).isFile()) return { path: rel, error: "no such file" };
        return { path: rel, content: readFileSync(absolute, "utf8").slice(0, READ_LIMIT) };
      }
    }),
    tool({
      name: "write_file",
      description: "Replace the whole content of a repository file (lockfiles cannot be written).",
      inputSchema: { path: "string", content: "string" },
      execute: ({ path, content }) => {
        const { absolute, rel } = insideRepo(root, path);
        if (PROTECTED_FILES.has(rel)) return { path: rel, error: "lockfiles are written by npm, not by hand" };
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, content);
        onWrite(rel);
        return { path: rel, written: content.length };
      }
    }),
    tool({
      name: "read_changelog",
      description: `Read the changelog that the installed ${packageName} ships, if any.`,
      execute: () => readChangelog(root, packageName)
    })
  ];
}
