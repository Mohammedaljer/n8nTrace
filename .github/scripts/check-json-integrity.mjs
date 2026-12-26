import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPOSITORY_ROOT = resolve(dirname(SCRIPT_PATH), "../..");
const IGNORED_DIRECTORIES = new Set([
  ".cache",
  ".git",
  "build",
  "coverage",
  "dist",
  "node_modules",
]);

function locationAt(text, index) {
  const before = text.slice(0, index);
  const lastNewline = before.lastIndexOf("\n");
  const line = before.split("\n").length;
  const column = index - lastNewline;
  return { line, column };
}

function propertyPath(parentPath, key) {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
    return `${parentPath}.${key}`;
  }
  return `${parentPath}[${JSON.stringify(key)}]`;
}

export function parseJsonText(text, filePath) {
  let index = 0;
  const duplicateKeys = [];

  function fail(message, at = index) {
    const { line, column } = locationAt(text, at);
    throw new Error(`${filePath}:${line}:${column}: ${message}`);
  }

  function skipTrivia() {
    while (index < text.length) {
      if (/\s/.test(text[index])) {
        index += 1;
        continue;
      }
      if (text.startsWith("//", index)) {
        index += 2;
        while (index < text.length && text[index] !== "\n") index += 1;
        continue;
      }
      if (text.startsWith("/*", index)) {
        const commentStart = index;
        index += 2;
        while (index < text.length && !text.startsWith("*/", index)) index += 1;
        if (index >= text.length)
          fail("Unterminated block comment", commentStart);
        index += 2;
        continue;
      }
      break;
    }
  }

  function parseString() {
    if (text[index] !== '"') fail("Expected a JSON string");
    index += 1;
    let value = "";

    while (index < text.length) {
      const character = text[index];
      index += 1;

      if (character === '"') return value;
      if (character.charCodeAt(0) <= 0x1f) {
        fail("Unescaped control character in string", index - 1);
      }
      if (character !== "\\") {
        value += character;
        continue;
      }

      if (index >= text.length) fail("Incomplete escape sequence");
      const escape = text[index];
      index += 1;
      const simpleEscapes = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
      };

      if (Object.hasOwn(simpleEscapes, escape)) {
        value += simpleEscapes[escape];
        continue;
      }

      if (escape !== "u")
        fail(`Invalid escape sequence \\${escape}`, index - 1);
      const hex = text.slice(index, index + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        fail("Invalid Unicode escape sequence", index - 2);
      }
      value += String.fromCharCode(Number.parseInt(hex, 16));
      index += 4;
    }

    fail("Unterminated JSON string");
  }

  function parseNumber() {
    const remaining = text.slice(index);
    const match = remaining.match(
      /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/,
    );
    if (!match) fail("Invalid JSON number");
    index += match[0].length;
    return Number(match[0]);
  }

  function parseLiteral(literal, value) {
    if (!text.startsWith(literal, index)) fail(`Expected ${literal}`);
    index += literal.length;
    return value;
  }

  function parseObject(path) {
    const value = Object.create(null);
    const seenKeys = new Map();
    index += 1;
    skipTrivia();

    if (text[index] === "}") {
      index += 1;
      return value;
    }

    while (index < text.length) {
      const keyStart = index;
      if (text[index] !== '"') fail("Expected a JSON object key");
      const key = parseString();
      const keyPath = propertyPath(path, key);
      skipTrivia();
      if (text[index] !== ":") fail("Expected ':' after object key");
      index += 1;
      skipTrivia();

      if (seenKeys.has(key)) {
        const duplicateLocation = locationAt(text, keyStart);
        const firstLocation = locationAt(text, seenKeys.get(key));
        duplicateKeys.push({
          key,
          path: keyPath,
          duplicateLine: duplicateLocation.line,
          duplicateColumn: duplicateLocation.column,
          firstLine: firstLocation.line,
          firstColumn: firstLocation.column,
        });
      } else {
        seenKeys.set(key, keyStart);
      }

      value[key] = parseValue(keyPath);
      skipTrivia();

      if (text[index] === "}") {
        index += 1;
        return value;
      }
      if (text[index] !== ",") fail("Expected ',' or '}' in object");
      index += 1;
      skipTrivia();
      if (text[index] === "}") {
        index += 1;
        return value;
      }
    }

    fail("Unterminated JSON object");
  }

  function parseArray(path) {
    const value = [];
    index += 1;
    skipTrivia();

    if (text[index] === "]") {
      index += 1;
      return value;
    }

    while (index < text.length) {
      value.push(parseValue(`${path}[${value.length}]`));
      skipTrivia();

      if (text[index] === "]") {
        index += 1;
        return value;
      }
      if (text[index] !== ",") fail("Expected ',' or ']' in array");
      index += 1;
      skipTrivia();
      if (text[index] === "]") {
        index += 1;
        return value;
      }
    }

    fail("Unterminated JSON array");
  }

  function parseValue(path) {
    skipTrivia();
    const character = text[index];

    if (character === "{") return parseObject(path);
    if (character === "[") return parseArray(path);
    if (character === '"') return parseString();
    if (character === "-" || /\d/.test(character ?? "")) return parseNumber();
    if (text.startsWith("true", index)) return parseLiteral("true", true);
    if (text.startsWith("false", index)) return parseLiteral("false", false);
    if (text.startsWith("null", index)) return parseLiteral("null", null);

    fail("Expected a JSON value");
  }

  skipTrivia();
  const value = parseValue("$");
  skipTrivia();
  if (index !== text.length) fail("Unexpected content after JSON document");

  return { value, duplicateKeys };
}

async function listJsonFiles(directory) {
  const files = [];
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.has(entry.name)) continue;
      files.push(...(await listJsonFiles(resolve(directory, entry.name))));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".json")) {
      files.push(resolve(directory, entry.name));
    }
  }

  return files;
}

function versionEntry(filePath, value) {
  return {
    filePath,
    value,
  };
}

function readExpectedVersion(argumentsList) {
  let rawVersion;
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument.startsWith("--expected-version=")) {
      rawVersion = argument.slice("--expected-version=".length);
      continue;
    }
    if (argument === "--expected-version") {
      rawVersion = argumentsList[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }

  if (!rawVersion) return undefined;
  const normalizedVersion = rawVersion.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(normalizedVersion)) {
    throw new Error(
      `Invalid --expected-version "${rawVersion}"; expected X.Y.Z or vX.Y.Z`,
    );
  }
  return normalizedVersion;
}

async function readVersionFile(errors) {
  try {
    return (
      await readFile(resolve(REPOSITORY_ROOT, "version.txt"), "utf8")
    ).trim();
  } catch (error) {
    errors.push(
      `version.txt: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

async function validateImageReferences(expectedVersion, errors) {
  const imageReference = `mohammedaljer/n8n-trace:v${expectedVersion}`;
  const referenceFiles = new Map([
    ["docker-compose.prod.yml", imageReference],
    ["README.md", imageReference],
    ["docs/deployment.md", `v${expectedVersion}`],
  ]);

  for (const [filePath, expectedReference] of referenceFiles) {
    try {
      const content = await readFile(
        resolve(REPOSITORY_ROOT, filePath),
        "utf8",
      );
      const markedLines = content
        .split(/\r?\n/)
        .filter((line) => line.includes("x-release-please-version"));
      if (markedLines.length === 0) {
        errors.push(
          `${filePath} has no x-release-please-version reference for ${expectedVersion}`,
        );
        continue;
      }
      if (markedLines.some((line) => !line.includes(expectedReference))) {
        errors.push(
          `${filePath} has a release marker that does not reference ${expectedReference}`,
        );
      }
      if (!content.includes(expectedReference)) {
        errors.push(
          `${filePath} does not reference release version ${expectedVersion}`,
        );
      }
    } catch (error) {
      errors.push(
        `${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function main() {
  let expectedVersionArgument;
  const argumentErrors = [];
  try {
    expectedVersionArgument = readExpectedVersion(process.argv.slice(2));
  } catch (error) {
    argumentErrors.push(error instanceof Error ? error.message : String(error));
  }

  const jsonFiles = await listJsonFiles(REPOSITORY_ROOT);
  const parsedFiles = new Map();
  const errors = [...argumentErrors];

  for (const filePath of jsonFiles) {
    const displayPath = relative(REPOSITORY_ROOT, filePath).replaceAll(
      "\\",
      "/",
    );
    try {
      const text = await readFile(filePath, "utf8");
      const result = parseJsonText(text, displayPath);
      parsedFiles.set(displayPath, result.value);
      for (const duplicate of result.duplicateKeys) {
        errors.push(
          `${displayPath}:${duplicate.duplicateLine}:${duplicate.duplicateColumn}: ` +
            `duplicate key "${duplicate.key}" at ${duplicate.path}; ` +
            `first declared at ${displayPath}:${duplicate.firstLine}:${duplicate.firstColumn}`,
        );
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  const backendPackage = parsedFiles.get("backend/package.json");
  const frontendPackage = parsedFiles.get("frontend/package.json");
  const backendLock = parsedFiles.get("backend/package-lock.json");
  const frontendLock = parsedFiles.get("frontend/package-lock.json");
  const releaseManifest = parsedFiles.get(".release-please-manifest.json");
  const releaseConfig = parsedFiles.get("release-please-config.json");
  const rootReleaseConfig = releaseConfig?.packages?.["."];
  const expectedVersion = expectedVersionArgument ?? backendPackage?.version;
  const versionFileValue = await readVersionFile(errors);
  const versionEntries = [
    versionEntry("backend/package.json version", backendPackage?.version),
    versionEntry("frontend/package.json version", frontendPackage?.version),
    versionEntry("backend/package-lock.json version", backendLock?.version),
    versionEntry(
      'backend/package-lock.json packages[""].version',
      backendLock?.packages?.[""]?.version,
    ),
    versionEntry("frontend/package-lock.json version", frontendLock?.version),
    versionEntry(
      'frontend/package-lock.json packages[""].version',
      frontendLock?.packages?.[""]?.version,
    ),
    versionEntry("version.txt", versionFileValue),
    versionEntry('.release-please-manifest.json["."]', releaseManifest?.["."]),
  ];

  if (typeof expectedVersion !== "string" || expectedVersion.length === 0) {
    errors.push("backend/package.json version must be a non-empty string");
  } else {
    for (const entry of versionEntries) {
      if (entry.value !== expectedVersion) {
        errors.push(
          `${entry.filePath} is "${entry.value ?? "missing"}"; ` +
            `expected "${expectedVersion}"`,
        );
      }
    }
    await validateImageReferences(expectedVersion, errors);
  }

  if (!releaseConfig) {
    errors.push("release-please-config.json could not be parsed");
  } else if (releaseConfig["make-latest"] !== true) {
    errors.push('release-please-config.json must set "make-latest": true');
  }

  if (
    releaseConfig?.["separate-pull-requests"] === false &&
    (rootReleaseConfig?.["package-name"] || rootReleaseConfig?.component)
  ) {
    errors.push(
      'release-please-config.json must not set a root package name or component when "separate-pull-requests" is false',
    );
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
    return;
  }

  console.log(
    `Validated ${jsonFiles.length} JSON files with no duplicate keys.`,
  );
  console.log(
    `All package, lockfile, Release Please, and image version fields match ${expectedVersion}.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  await main();
}
