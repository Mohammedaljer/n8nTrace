import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SECURITY_START = "<!-- SECURITY-UPDATES-START -->";
const SECURITY_END = "<!-- SECURITY-UPDATES-END -->";
const SECURITY_IDENTIFIERS_START = "<!-- SECURITY-IDENTIFIERS-START -->";
const SECURITY_IDENTIFIERS_END = "<!-- SECURITY-IDENTIFIERS-END -->";
const SECURITY_ID_PATTERN =
  /\b(?:CVE-\d{4}-\d{4,}|GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4})\b/giu;
const SECURITY_ADVISORY_CACHE = new Map();
const SECURITY_IDENTIFIER_CACHE = new Set();

export function extractSecurityIdentifiers(text) {
  return [
    ...new Set(
      (text.match(SECURITY_ID_PATTERN) ?? []).map((identifier) =>
        identifier.toUpperCase(),
      ),
    ),
  ];
}

export function extractPullSecurityIdentifiers(text) {
  const start = text.indexOf(SECURITY_IDENTIFIERS_START);
  const end = text.indexOf(SECURITY_IDENTIFIERS_END, start);
  if (start === -1 || end === -1) {
    return extractSecurityIdentifiers(text);
  }

  return extractSecurityIdentifiers(
    text.slice(start + SECURITY_IDENTIFIERS_START.length, end),
  );
}

export function buildSecuritySection(entries) {
  const lines = entries
    .sort((left, right) => left.number - right.number)
    .map((entry) => {
      const title = escapeMarkdownText(entry.title)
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

export function escapeMarkdownText(text) {
  return String(text ?? "").replace(
    /([\\`*_{}[\]<>()#+.!|~-])/g,
    "\\$1",
  );
}

export function isPullInRelease(pull, defaultBranch, releaseCommits) {
  return (
    Boolean(pull?.merged_at) &&
    pull?.base?.ref === defaultBranch &&
    releaseCommits.has(pull?.merge_commit_sha)
  );
}

export function advisoryContainsIdentifier(advisory, identifier) {
  if (!advisory) return false;
  if (
    advisory.ghsa_id === identifier ||
    advisory.cve_id === identifier
  ) {
    return true;
  }

  return Boolean(
    advisory.identifiers?.some(
      (entry) => entry.value?.toUpperCase() === identifier,
    ),
  );
}

export function nvdResponseContainsIdentifier(response, identifier) {
  return Boolean(
    response?.vulnerabilities?.some(
      (entry) => entry?.cve?.id?.toUpperCase() === identifier,
    ),
  );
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

async function verifySecurityIdentifiers(token, identifiers) {
  const verifiedIdentifiers = [];

  for (const identifier of identifiers) {
    if (SECURITY_IDENTIFIER_CACHE.has(identifier)) {
      verifiedIdentifiers.push(identifier);
      continue;
    }

    let advisories = SECURITY_ADVISORY_CACHE.get(identifier);
    if (!advisories) {
      const path = identifier.startsWith("GHSA-")
        ? `/advisories/${encodeURIComponent(identifier)}`
        : `/advisories?cve_id=${encodeURIComponent(identifier)}&per_page=100`;
      const response = await githubRequest(token, path);
      advisories = Array.isArray(response) ? response : [response];
      SECURITY_ADVISORY_CACHE.set(identifier, advisories);
    }

    let isVerified = advisories.some((advisory) =>
      advisoryContainsIdentifier(advisory, identifier),
    );
    if (!isVerified && identifier.startsWith("CVE-")) {
      const nvdHeaders = {
        Accept: "application/json",
        "User-Agent": "n8n-trace-release-notes",
      };
      if (process.env.NVD_API_KEY) {
        nvdHeaders.apiKey = process.env.NVD_API_KEY;
      }
      const nvdResponse = await fetch(
        `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${encodeURIComponent(identifier)}`,
        { headers: nvdHeaders },
      );
      if (!nvdResponse.ok) {
        throw new Error(
          `NVD API lookup for ${identifier} failed with ${nvdResponse.status}`,
        );
      }
      isVerified = nvdResponseContainsIdentifier(
        await nvdResponse.json(),
        identifier,
      );
    }

    if (!isVerified) {
      throw new Error(
        `Security identifier ${identifier} was not found in the GitHub Advisory Database or NVD`,
      );
    }
    SECURITY_IDENTIFIER_CACHE.add(identifier);
    verifiedIdentifiers.push(identifier);
  }

  return verifiedIdentifiers;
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
  const repositoryDetails = await githubRequest(token, repositoryPath);
  const release = await githubRequest(
    token,
    `${repositoryPath}/releases/tags/${encodeURIComponent(releaseTag)}`,
  );
  const commits = git(["rev-list", `${previousTag}..${releaseTag}`])
    .split(/\r?\n/)
    .filter(Boolean);
  const releaseCommits = new Set(commits);
  const pullNumbers = new Set();

  for (const commitSha of commits) {
    for (const number of pullNumbersFromCommitMessage(commitSha)) {
      pullNumbers.add(number);
    }

    const associatedPulls = await githubRequest(
      token,
      `${repositoryPath}/commits/${commitSha}/pulls?per_page=100`,
    );
    for (const pull of associatedPulls) {
      if (Number.isInteger(pull.number)) pullNumbers.add(pull.number);
    }
  }

  const seenIdentifiers = new Set();
  const securityEntries = [];
  for (const pullNumber of [...pullNumbers].sort(
    (left, right) => left - right,
  )) {
    const pull = await githubRequest(
      token,
      `${repositoryPath}/pulls/${pullNumber}`,
    );
    if (
      !isPullInRelease(
        pull,
        repositoryDetails.default_branch,
        releaseCommits,
      )
    ) {
      continue;
    }

    const extractedIdentifiers = extractPullSecurityIdentifiers(
      `${pull.title ?? ""}\n${pull.body ?? ""}`,
    );
    const identifiers = (
      await verifySecurityIdentifiers(token, extractedIdentifiers)
    ).filter((identifier) => {
      if (seenIdentifiers.has(identifier)) return false;
      seenIdentifiers.add(identifier);
      return true;
    });
    if (identifiers.length === 0) continue;

    securityEntries.push({
      number: pullNumber,
      title: pull.title ?? "Security update",
      identifiers,
    });
  }

  if (securityEntries.length === 0) {
    warning(
      `No CVE or GHSA identifiers were found in merged pull requests ` +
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
    `Added ${securityEntries.length} merged security entries to ${releaseTag}.`,
  );
  summary(
    `Security release notes: added ${securityEntries.length} merged ` +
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

  const markedIdentifiers = extractPullSecurityIdentifiers(
    "Unresolved CVE-2026-99999.\n" +
      "<!-- SECURITY-IDENTIFIERS-START -->\n" +
      "Fixed CVE-2026-12345 and GHSA-1234-ABCD-5678.\n" +
      "<!-- SECURITY-IDENTIFIERS-END -->\n" +
      "Not affected: CVE-2026-88888.",
  );
  if (
    markedIdentifiers.length !== 2 ||
    markedIdentifiers.includes("CVE-2026-99999") ||
    markedIdentifiers.includes("CVE-2026-88888")
  ) {
    throw new Error("Marked security identifier extraction self-test failed");
  }

  if (
    escapeMarkdownText("[unsafe] `title`") !==
    "\\[unsafe\\] \\`title\\`"
  ) {
    throw new Error("Security release Markdown escaping self-test failed");
  }

  const matchingCommit = new Set(["abc123"]);
  if (
    !isPullInRelease(
      {
        merged_at: "2026-01-01T00:00:00Z",
        base: { ref: "main" },
        merge_commit_sha: "abc123",
      },
      "main",
      matchingCommit,
    ) ||
    isPullInRelease(
      {
        merged_at: "2026-01-01T00:00:00Z",
        base: { ref: "main" },
        merge_commit_sha: "outside-release",
      },
      "main",
      matchingCommit,
    )
  ) {
    throw new Error("Merged pull request release matching self-test failed");
  }

  if (
    !advisoryContainsIdentifier(
      {
        ghsa_id: "GHSA-1234-ABCD-5678",
        identifiers: [
          { type: "CVE", value: "CVE-2026-12345" },
        ],
      },
      "CVE-2026-12345",
    ) ||
    advisoryContainsIdentifier(
      { ghsa_id: "GHSA-1234-ABCD-5678" },
      "CVE-2026-99999",
    )
  ) {
    throw new Error("Advisory identifier validation self-test failed");
  }

  if (
    !nvdResponseContainsIdentifier(
      {
        vulnerabilities: [
          { cve: { id: "CVE-2026-33814" } },
        ],
      },
      "CVE-2026-33814",
    ) ||
    nvdResponseContainsIdentifier(
      { vulnerabilities: [] },
      "CVE-2026-33814",
    )
  ) {
    throw new Error("NVD identifier validation self-test failed");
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
      console.error(
        `::error::Release note enrichment failed; publishing will stop: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      summary("Security release notes enrichment failed; publishing stopped.");
      process.exitCode = 1;
    }
  }
}
