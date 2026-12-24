import * as tar from "tar";
import { Octokit } from "@octokit/rest";
import core from "@actions/core";
import { execFile, execSync } from "node:child_process";
import fs from "node:fs";
import github from "@actions/github";
import path from "node:path";
import { promisify } from "node:util";
import request from "request";

const execFileAsync = promisify(execFile);

function excludeWorkspaceFromDefender() {
  if (process.platform !== "win32") return;
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!workspace) return;
  try {
    execSync(
      `powershell -Command "Add-MpPreference -ExclusionPath '${workspace}' -ErrorAction Stop"`,
      { stdio: "inherit" },
    );
    console.log("Excluded", workspace, "from Windows Defender real-time scanning");
  } catch (err) {
    // Non-fatal: exclusion may fail on runners without admin rights (e.g. some self-hosted setups).
    // Retry logic in extractArchiveWithRetry still covers this case.
    console.log("Could not add Defender exclusion (continuing anyway):", err.message);
  }
}

const WAIT_POLL_MS = 30000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// GitHub API sometimes fails transiently (5xx, "other side closed"): retry those, not 4xx.
async function apiWithRetry(name, call, retries = 5, baseDelayMs = 2000) {
  for (let i = 0; i < retries; i++) {
    try {
      return await call();
    } catch (err) {
      const transient = !err.status || err.status >= 500 || err.status === 429;
      if (!transient || i === retries - 1) throw err;
      const delayMs = baseDelayMs * (i + 1);
      console.log(
        `${name} failed (${err.status || "no status"}: ${err.message}), retrying in ${delayMs}ms... (${i + 1}/${retries})`,
      );
      await sleep(delayMs);
    }
  }
}

async function unlinkWithRetry(filePath, retries = 6, delayMs = 500) {
  for (let i = 0; i < retries; i++) {
    try {
      fs.unlinkSync(filePath);
      return;
    } catch (err) {
      const busy = err.code === "EBUSY" || err.code === "EPERM";
      if (!busy || i === retries - 1) throw err;
      console.log(
        `File busy (${filePath}), retrying delete in ${delayMs}ms... (${i + 1}/${retries})`,
      );
      await sleep(delayMs);
    }
  }
}

async function extractArchiveWithRetry(zipName, destPath, retries = 10, baseDelayMs = 2000) {
  for (let i = 0; i < retries; i++) {
    try {
      // Async so archives from different repositories are extracted in parallel
      fs.mkdirSync(destPath, { recursive: true });
      if (process.platform === "win32") {
        // Windows bsdtar reads zip files and is much faster than Expand-Archive
        const tarExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
        await execFileAsync(tarExe, ["-xf", zipName, "-C", destPath]);
      } else {
        await execFileAsync("unzip", ["-o", "-q", zipName, "-d", destPath]);
      }
      return;
    } catch (err) {
      const stderrText = err.stderr ? err.stderr.toString() : "";
      console.error(stderrText);
      if (i === retries - 1) throw err;
      const delayMs = baseDelayMs * (i + 1);
      console.log(
        `Extraction of ${zipName} failed, retrying in ${delayMs}ms... (${i + 1}/${retries})`,
      );
      await sleep(delayMs);
    }
  }
}

function fetchAsset(asset, token) {
  return new Promise((resolve, reject) => {
    const writeStream = fs.createWriteStream(asset.name);
    const req = request({
      url: asset.url,
      method: "GET",
      headers: {
        accept: "application/octet-stream",
        Authorization: "Bearer " + token,
        "User-Agent": "",
      },
    });
    let statusCode;
    req.on("response", (response) => {
      statusCode = response.statusCode;
    });
    req.on("error", reject);
    writeStream.on("error", reject);
    writeStream.on("close", () => {
      if (statusCode !== 200) {
        reject(new Error(`HTTP status ${statusCode}`));
        return;
      }
      const size = fs.statSync(asset.name).size;
      if (asset.size && size !== asset.size) {
        reject(new Error(`incomplete file (${size}/${asset.size} bytes)`));
        return;
      }
      resolve();
    });
    req.pipe(writeStream);
  });
}

function removeFile(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore, file may not have been created yet
  }
}

async function downloadAssetWithRetry(asset, token, retries = 5, baseDelayMs = 2000) {
  for (let i = 0; i < retries; i++) {
    try {
      await fetchAsset(asset, token);
      return;
    } catch (err) {
      console.error(`Download of ${asset.name} failed: ${err.message}`);
      removeFile(asset.name);
      if (i === retries - 1) throw err;
      const delayMs = baseDelayMs * (i + 1);
      console.log(`Retrying download of ${asset.name} in ${delayMs}ms... (${i + 1}/${retries})`);
      await sleep(delayMs);
    }
  }
}

// A corrupted archive cannot be fixed by extracting it again: download it again.
async function downloadAndExtractWithRetry(asset, token, destPath, retries = 3) {
  for (let i = 0; i < retries; i++) {
    await downloadAssetWithRetry(asset, token);
    try {
      await extractArchiveWithRetry(asset.name, destPath, 3);
      return;
    } catch (err) {
      if (i === retries - 1) throw err;
      console.log(
        `Extraction of ${asset.name} keeps failing, downloading it again... (${i + 1}/${retries})`,
      );
      await unlinkWithRetry(asset.name);
    }
  }
}

async function download_asset(asset, token, destPath) {
  const extension = asset.name.split(".").pop();
  if (extension == "zip") {
    console.log("Unzipping", asset.name);
    await downloadAndExtractWithRetry(asset, token, destPath);
    let extract_name = asset.name.slice(0, -4);
    if (extract_name.endsWith("-private")) extract_name = extract_name.slice(0, -8);
    const result = path.join(destPath, extract_name);
    console.log("Unzip to:", extract_name);
    console.log("Result:", result);
    await unlinkWithRetry(asset.name);
    return result;
  }
  await downloadAssetWithRetry(asset, token);
  if (extension == "gz") {
    console.log("Untaring", asset.name);
    return new Promise((resolve, reject) => {
      fs.createReadStream(asset.name)
        .pipe(tar.x())
        .on("error", reject)
        .on("close", async function () {
          try {
            let extract_name = asset.name.slice(0, -7);
            if (extract_name.endsWith("-private")) {
              extract_name = extract_name.slice(0, -8);
            }
            console.log("Untar to:", extract_name);
            const result = path.join(process.env.GITHUB_WORKSPACE, extract_name);
            console.log("Result:", result);
            await unlinkWithRetry(asset.name);
            resolve(result);
          } catch (err) {
            reject(err);
          }
        });
    });
  } else {
    console.log("Downloading", asset.name);
    return path.join(process.env.GITHUB_WORKSPACE, asset.name);
  }
}

function selectRelease(octokit, owner, repo, branch, base) {
  return branch.includes("master")
    ? apiWithRetry(`getLatestRelease ${repo}`, () =>
        octokit.repos.getLatestRelease({ owner, repo }),
      ).then((release) => release.data.id)
    : apiWithRetry(`listReleases ${repo}`, async () => {
        const releases = await octokit.repos.listReleases({ owner, repo, per_page: 100 });
        // GitHub sometimes transiently answers 200 with an empty list: retry it as a transient error
        if (!releases.data.length) {
          throw new Error(`No release found for ${owner}/${repo}`);
        }
        return releases;
      }).then((releases) => {
        // GitHub does not return releases in chronological order (e.g. v1.0.0-rc.10 can come after v1.0.0-rc.6)
        const releaseDate = (r) => Date.parse(r.published_at || r.created_at);
        releases.data.sort((a, b) => releaseDate(b) - releaseDate(a));
        if (github.context.payload.pull_request) {
          console.log(
            "pull_request:",
            github.context.payload.pull_request.head.ref,
            "->",
            github.context.payload.pull_request.base.ref,
          );
          const head_release = releases.data.find(
            (r) => r.name === github.context.payload.pull_request.head.ref,
          );
          if (head_release) {
            console.log("Found head release:", head_release.name, " for ", repo);
            return head_release.id;
          }
          const base_release = releases.data.find(
            (r) => r.name === github.context.payload.pull_request.base.ref,
          );
          if (base_release) {
            console.log("Found base release:", base_release.name, " for ", repo);
            return base_release.id;
          }
        }
        const branch_release = releases.data.find((r) => r.name === branch);
        if (branch_release) {
          console.log("Found branch release:", branch_release.name, " for ", repo);
          return branch_release.id;
        }
        const base_release = releases.data.find((r) => r.name === base);
        if (base_release) {
          console.log("Found base release:", base_release.name, " for ", repo);
          return base_release.id;
        }
        const release = releases.data.find(
          (r) => r.name.startsWith("v") && r.name.includes("-rc."),
        );
        if (release) {
          console.log("Found release:", release.name, " for ", repo);
          return release.id;
        }
        console.log("Found default release:", releases.data[0].name, " for ", repo);
        return releases.data[0].id;
      });
}

// Selected release and its assets, from a previous selection output when available (no API call)
function getRelease(octokit, selection, owner, repo, branch, base) {
  const selected = selection[`${owner}/${repo}`];
  if (selected) {
    console.log("Using selected release", selected.release_id, "for", repo);
    return Promise.resolve(selected);
  }
  return selectRelease(octokit, owner, repo, branch, base).then((release_id) =>
    apiWithRetry(`listReleaseAssets ${repo}`, () =>
      octokit.repos.listReleaseAssets({ owner, repo, release_id, per_page: 100 }),
    ).then((assets) => ({
      release_id,
      assets: assets.data.map(({ name, url, size, updated_at }) => ({
        name,
        url,
        size,
        updated_at,
      })),
    })),
  );
}

function main() {
  try {
    excludeWorkspaceFromDefender();
    const repos = core.getInput("repository");
    const directory = core.getInput("directory");
    if (repos.length) {
      let promises = [];
      const file = core.getInput("file", { required: true });
      const token = core.getInput("token");
      const branch = core.getInput("branch");
      const base = core.getInput("base");
      const download = core.getInput("download") !== "false";
      const wait_seconds = Number(core.getInput("wait") || 0);
      const required = core.getInput("required") === "true";
      const selection = JSON.parse(core.getInput("selection") || "{}");
      const new_selection = {};
      const octokit = new Octokit({ auth: token });
      repos.split(";").forEach((owner_repo) => {
        if (!owner_repo.length) {
          return;
        }
        const owner_repo_array = owner_repo.split("/");
        let owner = "Geode-solutions";
        let repo = owner_repo_array[0];
        if (owner_repo_array.length == 2) {
          owner = owner_repo_array[0];
          repo = owner_repo_array[1];
        }
        let promise = new Promise(function (resolve, reject) {
          console.log("Looking for repository:", repo);
          getRelease(octokit, selection, owner, repo, branch, base)
            .then(async (selected) => {
              let { release_id, assets } = selected;
              let filtered_assets = assets.filter((asset) => asset.name.includes(file));
              if (download && wait_seconds > 0 && !filtered_assets.length) {
                // A release is published before its assets are uploaded: wait for them
                const deadline = Date.now() + wait_seconds * 1000;
                while (!filtered_assets.length && Date.now() < deadline) {
                  console.log(`No asset matching "${file}" in ${repo} yet, waiting...`);
                  await sleep(WAIT_POLL_MS);
                  const listed = await apiWithRetry(`listReleaseAssets ${repo}`, () =>
                    octokit.repos.listReleaseAssets({ owner, repo, release_id, per_page: 100 }),
                  );
                  assets = listed.data.map(({ name, url, size, updated_at }) => ({
                    name,
                    url,
                    size,
                    updated_at,
                  }));
                  filtered_assets = assets.filter((asset) => asset.name.includes(file));
                }
                if (!filtered_assets.length) {
                  throw new Error(
                    `No asset matching "${file}" in the release ${release_id} of ${repo} after ${wait_seconds}s`,
                  );
                }
              }
              if (download && required && !filtered_assets.length) {
                // e.g. a branch release whose job publishing this asset failed
                const release = await apiWithRetry(`getRelease ${repo}`, () =>
                  octokit.repos.getRelease({ owner, repo, release_id }),
                );
                throw new Error(
                  `No asset matching "${file}" in the release "${release.data.name}" of ${repo}: ${release.data.html_url}`,
                );
              }
              new_selection[`${owner}/${repo}`] = { release_id, assets: filtered_assets };
              if (!download) {
                // Identifies the selected build: assets re-uploaded with --clobber keep the release id
                const updated = filtered_assets.map((asset) => asset.updated_at).sort();
                resolve([`${repo}:${release_id}:${updated.at(-1) || ""}`]);
                return;
              }
              let results = [];
              for (let i = 0; i < filtered_assets.length; i++) {
                console.log("Asset name:", filtered_assets[i].name);
                const result = await download_asset(filtered_assets[i], token, directory);
                results.push(result);
              }
              resolve(results);
            })
            .catch(reject);
        });
        promises.push(promise);
      });
      Promise.all(promises)
        .then((outputs) => {
          let result = "";
          outputs.forEach((output) => {
            console.log("Output:", output);
            output.forEach((file) => {
              result += file + ";";
            });
          });
          result = result.slice(0, -1);
          core.setOutput(download ? "path" : "releases", result);
          core.setOutput("selection", JSON.stringify(new_selection));
          console.log("Final result:", result);
        })
        .catch((error) => core.setFailed(error.message));
    }
  } catch (error) {
    core.setFailed(error.message);
  }
}

// Call the main function to run the action
main();
