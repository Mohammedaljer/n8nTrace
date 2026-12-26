import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SECURITY_START = "<!-- SECURITY-UPDATES-START -->";
const SECURITY_END = "<!-- SECURITY-UPDATES-END -->";
const SECURITY_ID_PATTERN =
  /\b(?:CVE-\d{4}-\d{4,}|GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4})\b/giu;

export function extractSecurityIdentifiers(text) {
  return [
    ...new Set(
      (text.match(SECURITY_ID_PATTERN) ?? []).map((identifier) =>
        identifier.toUpperCase(),
      ),
    ),
  ];
}

export function buildSecuritySection(entries) {
  const lines = entries
    .sort((left, right) => left.number - right.number)
    .map((entry) => {
      const title = entry.title
        .replace(/[\r\n]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return (
        `- Security update: ${title} (#${entry.number}) ` +
        `(${entry.identifiers.join(" / ")})`
      );
    });

  return [
    SECURITY_START,
    "## Security Updates",
    "",
    ...lines,
    SECURITY_END,
  ].join("\n");
}

export function mergeSecuritySection(body, entries) {
  const existingSection =
    /\n*<!-- SECURITY-UPDATES-START -->[\s\S]*?<!-- SECURITY-UPDATES-END -->\n*/g;
  const baseBody = (body ?? "").replace(existingSection, "\n").trimEnd();
  return `${baseBody}${baseBody ? "\n\n" : ""}${buildSecuritySection(entries)}\n`;
}

function warning(message) {
  console.log(`::warning::${message}`);
}

function summary(message) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`, "utf8");
  }
}

function git(argumentsList) {
  return execFileSync("git", argumentsList, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function githubRequest(token, path, options = {}) {
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
  const response = await fetch(`${apiUrl}${path}`, {
    method: options.method ?? "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "n8n-trace-release-notes",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  if (!response.ok) {
    const details = await response.text();
    throw new Error(
      `GitHub API ${options.method ?? "GET"} ${path} failed with ` +
        `${response.status}: ${details.slice(0, 500)}`,
    );
  }

  if (response.status === 204) return undefined;
  return response.json();
}

function previousReleaseTag(currentTag) {
  const tags = git([
    "tag",
    "--list",
    "v[0-9]*",
    "--sort=-version:refname",
    "--merged",
    `${currentTag}^{commit}`,
  ])
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((tag) => /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag));

  return tags.find((tag) => tag !== currentTag);
}

function pullNumbersFromCommitMessage(commitSha) {
  const message = git(["show", "-s", "--format=%B", commitSha]);
  const numbers = [];
  for (const match of message.matchAll(/\(#(\d+)\)/g)) {
    numbers.push(Number.parseInt(match[1], 10));
  }
  return numbers;
}

async function enrichReleaseNotes() {
  const repository = process.env.GITHUB_REPOSITORY;
  const releaseTag = process.env.RELEASE_TAG;
  const token = process.env.GH_TOKEN;

  if (!repository) throw new Error("GITHUB_REPOSITORY is not set");
  if (!releaseTag) throw new Error("RELEASE_TAG is not set");
  if (!token) throw new Error("GH_TOKEN is not set");

  const previousTag = previousReleaseTag(releaseTag);
  if (!previousTag) {
    warning(
      `No previous semantic version tag was found before ${releaseTag}; ` +
        "the release body was left unchanged.",
    );
    summary(
      "Security release notes: no previous semantic version tag was available.",
    );
    return;
  }

  const repositoryPath = `/repos/${repository}`;
  const release = await githubRequest(
    token,
    `${repositoryPath}/releases/tags/${encodeURIComponent(releaseTag)}`,
  );
  const commits = git(["rev-list", `${previousTag}..${releaseTag}`])
    .split(/\r?\n/)
    .filter(Boolean);
  const pullNumbers = new Set();

  for (const commitSha of commits) {
    for (const number of pullNumbersFromCommitMessage(commitSha)) {
      pullNumbers.add(number);
    }

    try {
      const associatedPulls = await githubRequest(
        token,
        `${repositoryPath}/commits/${commitSha}/pulls?per_page=100`,
      );
      for (const pull of associatedPulls) {
        if (Number.isInteger(pull.number)) pullNumbers.add(pull.number);
      }
    } catch (error) {
      warning(
        `Could not inspect associated pull requests for ${commitSha}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const seenIdentifiers = new Set();
  const securityEntries = [];
  for (const pullNumber of [...pullNumbers].sort(
    (left, right) => left - right,
  )) {
    try {
      const pull = await githubRequest(
        token,
        `${repositoryPath}/pulls/${pullNumber}`,
      );
      const author = pull.user?.login;
      const headRef = pull.head?.ref ?? "";
      const isDependabot =
        author === "dependabot[bot]" || headRef.startsWith("dependabot/");
      if (!isDependabot) continue;

      const identifiers = extractSecurityIdentifiers(
        `${pull.title ?? ""}\n${pull.body ?? ""}`,
      ).filter((identifier) => {
        if (seenIdentifiers.has(identifier)) return false;
        seenIdentifiers.add(identifier);
        return true;
      });
      if (identifiers.length === 0) continue;

      securityEntries.push({
        number: pullNumber,
        title: pull.title ?? "Dependabot security update",
        identifiers,
      });
    } catch (error) {
      warning(
        `Could not read pull request #${pullNumber}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (securityEntries.length === 0) {
    warning(
      `No CVE or GHSA identifiers were found in Dependabot pull requests ` +
        `between ${previousTag} and ${releaseTag}; the release body was left unchanged.`,
    );
    summary("Security release notes: no CVE or GHSA identifiers were found.");
    return;
  }

  const updatedBody = mergeSecuritySection(release.body, securityEntries);
  await githubRequest(token, `${repositoryPath}/releases/${release.id}`, {
    method: "PATCH",
    body: { body: updatedBody },
  });

  console.log(
    `Added ${securityEntries.length} Dependabot security entries to ${releaseTag}.`,
  );
  summary(
    `Security release notes: added ${securityEntries.length} Dependabot ` +
      `pull request entries to ${releaseTag}.`,
  );
}

function runSelfTest() {
  const text =
    "Fixes CVE-2026-12345 and ghsa-1234-abcd-5678. " +
    "Duplicate CVE-2026-12345.";
  const identifiers = extractSecurityIdentifiers(text);
  if (
    identifiers.length !== 2 ||
    !identifiers.includes("CVE-2026-12345") ||
    !identifiers.includes("GHSA-1234-ABCD-5678")
  ) {
    throw new Error("Security identifier extraction self-test failed");
  }

  const section = buildSecuritySection([
    {
      number: 15,
      title: "fix(deps): bump morgan",
      identifiers,
    },
  ]);
  if (
    !section.includes("## Security Updates") ||
    !section.includes("#15") ||
    !section.includes("CVE-2026-12345")
  ) {
    throw new Error("Security release section self-test failed");
  }

  console.log("Release notes security section self-test passed.");
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  if (process.env.SECURITY_NOTES_SELF_TEST === "true") {
    runSelfTest();
  } else {
    try {
      await enrichReleaseNotes();
    } catch (error) {
      warning(
        `Release note enrichment failed but publishing will continue: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      summary(
        "Security release notes enrichment failed; publishing continued.",
      );
    }
  }
}
