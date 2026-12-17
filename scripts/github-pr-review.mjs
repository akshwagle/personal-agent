import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";
import { readPrivateJson } from "../src/calendar.js";
import { pinGitReviewRepository, prepareGitHubPrReview, GitReviewError } from "../src/github-pr-review.js";

const [action, file, output, ...extra] = process.argv.slice(2);
try {
  if (action === "pin" && file && !output) {
    console.log(JSON.stringify(pinGitReviewRepository({ path: file }), null, 2));
  } else if (action === "prepare" && file && output && !extra.length && isAbsolute(file) && isAbsolute(output)) {
    const input = readPrivateJson(file, 48_000);
    if (!input || input.approved !== true) throw new GitReviewError("Set approved to true after reviewing the exact local input.");
    const folder = dirname(output);
    const stat = lstatSync(folder);
    const delta = relative(input.repository.path, output);
    if (realpathSync(folder) !== folder || !stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077 ||
        (!isAbsolute(delta) && !delta.startsWith("../"))) throw new GitReviewError("Save the review in an owner-only directory outside the approved checkout.");
    const review = await prepareGitHubPrReview({ ...input, authorize: () => true });
    writeFileSync(output, JSON.stringify(review, null, 2) + "\n", { flag: "wx", mode: 0o600, flush: true });
    console.log("Saved the private local pull request review. Provider actions await separate approval.");
  } else {
    console.error("Use github-pr-review.mjs pin ABSOLUTE_REPOSITORY or prepare ABSOLUTE_APPROVAL_JSON ABSOLUTE_NEW_REVIEW_JSON.");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof GitReviewError ? error.message : "The local review could not be saved. Check input and choose a new private output file.");
  process.exitCode = 1;
}
