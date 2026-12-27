import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { readAssets } from "./release-assets.mjs";
import {
  compareVersions,
  readRelease,
  releaseMetadata,
  repository,
} from "./release-notes.mjs";

/**
 * Only the two privileged workflow steps receive the token. Asset bytes go
 * directly to GitHub's upload host, never to a URL taken from a release body.
 */
async function github(path, { method = "GET", json, asset } = {}) {
  const host = asset ? "uploads.github.com" : "api.github.com";
  const url = `https://${host}/repos/${process.env.GITHUB_REPOSITORY}/${path}`;
  const response = await fetch(url, {
    body: asset ? readFileSync(asset.path) : JSON.stringify(json),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      "Content-Type": asset ? "application/octet-stream" : "application/json",
      "User-Agent": "RecoPaste-Release-CI",
    },
    method,
    redirect: "error",
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok)
    throw new Error(
      `GitHub ${method} ${path} failed (HTTP ${response.status})`,
    );
  if (response.status === 204) return null;
  return response.json();
}

/**
 * Peel an annotated tag to its commit. Detect moved or deleted tags on reruns
 * and again immediately before flipping the draft to public.
 */
async function checkTag(api, tag, sha) {
  const ref = await api(`git/ref/tags/${tag}`);
  let object = ref.object;
  if (object.type === "tag") {
    const tagObject = await api(`git/tags/${object.sha}`);
    object = tagObject.object;
  }
  if (object.type !== "commit" || object.sha !== sha) {
    throw new Error(`Tag ${tag} no longer points to ${sha}`);
  }
}

/**
 * GitHub may ignore target_commitish for an existing tag. Bind the draft to
 * the verified commit directly and remove the marker on publication.
 */
function draftBody(metadata, sha) {
  return `<!-- RecoPaste release ${sha} -->\n\n${metadata.body}`;
}

/**
 * Only an untouched workflow draft bound to this tag and commit may be changed.
 */
function assertDraft(release, metadata, sha) {
  if (
    release.tag_name !== metadata.tag_name ||
    !release.draft ||
    release.prerelease !== metadata.prerelease ||
    release.name !== metadata.name ||
    release.body?.replaceAll("\r\n", "\n").trim() !==
      draftBody(metadata, sha) ||
    !Number.isSafeInteger(release.id)
  ) {
    throw new Error(
      `Refusing to modify a published or unrelated release for ${metadata.tag_name}`,
    );
  }
}

/**
 * The tag lookup endpoint excludes drafts. Search all pages with the write
 * token and fail closed on duplicate drafts or a previously published tag.
 */
async function findDraft(api, metadata, sha) {
  const tag = metadata.tag_name;
  let draft;
  for (let page = 1; ; page += 1) {
    const releases = await api(`releases?per_page=100&page=${page}`);
    for (const release of releases) {
      if (
        !metadata.prerelease &&
        !release.draft &&
        !release.prerelease &&
        /^v\d+\.\d+\.\d+$/.test(release.tag_name) &&
        compareVersions(release.tag_name.slice(1), tag.slice(1)) > 0
      ) {
        throw new Error(
          `Refusing to replace a newer stable release: ${release.tag_name}`,
        );
      }
      if (release.tag_name !== tag) continue;
      assertDraft(release, metadata, sha);
      if (draft) throw new Error(`Multiple drafts exist for ${tag}`);
      draft = release;
    }
    if (releases.length < 100) break;
  }
  return draft;
}

/**
 * Reuse the original draft when a build or an upload is retried.
 */
export async function prepareDraft(api, metadata, sha) {
  const tag = metadata.tag_name;
  await checkTag(api, tag, sha);
  let draft = await findDraft(api, metadata, sha);
  if (!draft) {
    draft = await api("releases", {
      json: {
        ...metadata,
        body: draftBody(metadata, sha),
        draft: true,
        target_commitish: sha,
      },
      method: "POST",
    });
    assertDraft(draft, metadata, sha);
  }
  return draft.id;
}

function matches(remote, asset) {
  return (
    remote?.state === "uploaded" &&
    remote.size === asset.size &&
    remote.digest === asset.digest
  );
}

/**
 * Reject foreign assets instead of silently deleting or publishing them.
 */
function indexAssets(remote, assets) {
  const byName = new Map();
  for (const item of remote) {
    if (
      byName.has(item.name) ||
      !assets.some((asset) => {
        return asset.name === item.name;
      })
    )
      throw new Error(`Unexpected draft asset: ${item.name}`);
    byName.set(item.name, item);
  }
  return byName;
}

/**
 * Both the release listing and the final draft lookup must show the complete
 * upload, even when one endpoint still returns an older snapshot.
 */
function verifyUploaded(uploaded, assets) {
  for (const asset of assets) {
    if (!matches(uploaded.get(asset.name), asset))
      throw new Error(`GitHub asset verification failed: ${asset.name}`);
  }
}

/**
 * Retry only a draft tied to the same commit. Matching assets survive a
 * partial upload. Re-check remotely stored bytes for every file before publish.
 */
export async function publishDraft(api, metadata, sha, id, assets) {
  const tag = metadata.tag_name;
  const endpoint = `releases/${id}`;

  /**
   * Refresh the draft before each change to avoid using stale asset IDs.
   */
  async function loadDraft() {
    const current = await api(endpoint);
    assertDraft(current, metadata, sha);
    if (current.id !== id) throw new Error("Release ID changed");
    return indexAssets(current.assets, assets);
  }

  await checkTag(api, tag, sha);
  for (const asset of assets) {
    const previous = (await loadDraft()).get(asset.name);
    if (matches(previous, asset)) continue;
    if (previous) {
      await api(`releases/assets/${previous.id}`, { method: "DELETE" });
      await loadDraft();
    }
    await api(`${endpoint}/assets?name=${encodeURIComponent(asset.name)}`, {
      asset,
      method: "POST",
    });
  }

  const draft = await findDraft(api, metadata, sha);
  if (draft?.id !== id) throw new Error("Draft changed during upload");
  verifyUploaded(indexAssets(draft.assets, assets), assets);
  await checkTag(api, tag, sha);
  verifyUploaded(await loadDraft(), assets);
  const result = await api(endpoint, {
    json: {
      ...metadata,
      draft: false,
      make_latest: metadata.prerelease ? "false" : "true",
    },
    method: "PATCH",
  });
  if (
    result.draft ||
    result.tag_name !== tag ||
    result.prerelease !== metadata.prerelease
  ) {
    throw new Error(`Unexpected release state for ${tag}`);
  }
  return result.html_url;
}

/**
 * The release tag and immutable SHA are outputs of the read-only verification job.
 */
async function main() {
  const {
    GITHUB_ACTIONS,
    GITHUB_REPOSITORY,
    GH_TOKEN,
    RELEASE_SHA,
    RELEASE_TAG,
  } = process.env;
  if (
    GITHUB_ACTIONS !== "true" ||
    !GH_TOKEN ||
    `https://github.com/${GITHUB_REPOSITORY}` !== repository
  ) {
    throw new Error(
      "Publishing is restricted to the RecoPaste GitHub Actions workflow",
    );
  }
  if (
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() !==
    RELEASE_SHA
  ) {
    throw new Error("Checkout does not match the verified commit");
  }
  const state = readRelease();
  const metadata = releaseMetadata(state, RELEASE_TAG);
  const command = process.argv[2];
  if (command === "draft") {
    const id = await prepareDraft(github, metadata, RELEASE_SHA);
    appendFileSync(process.env.GITHUB_OUTPUT, `release_id=${id}\n`);
    return;
  }
  const id = Number(process.env.RELEASE_ID);
  if (command !== "publish" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Expected publish and a valid draft release ID");
  }
  const assets = readAssets("release-artifacts", state.version);
  const url = await publishDraft(github, metadata, RELEASE_SHA, id, assets);
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Published [${metadata.name}](${url}) with ${assets.length} verified files.\n`,
  );
}

if (import.meta.main) await main();
