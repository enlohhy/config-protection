import { Context } from "../types";
import { isProtectedConfigFile, isAuthorizedRole } from "../utils/config-protection";

const DEFAULT_CONFIG_PATHS = [
  ".ubiquity-os.config.yml",
  ".ubiquity-os.config.yaml",
  "ubiquity-os.config.yml",
  "ubiquity-os.config.yaml",
  ".github/ubiquity-os.config.yml",
  ".github/ubiquity-os.config.yaml",
];

const DEFAULT_ALLOWED_ROLES = ["admin", "billing_manager"];
const GIT_TREE_MODES = ["100644", "100755", "040000", "160000", "120000"] as const;
const GIT_TREE_TYPES = ["blob", "tree", "commit"] as const;

type GitTreeMode = (typeof GIT_TREE_MODES)[number];
type GitTreeType = (typeof GIT_TREE_TYPES)[number];
type RevertTreeEntry =
  | {
      path: string;
      sha: null;
    }
  | {
      path: string;
      mode: GitTreeMode;
      type: GitTreeType;
      sha: string;
    };

function isGitTreeMode(value: string | null | undefined): value is GitTreeMode {
  return value !== undefined && value !== null && GIT_TREE_MODES.includes(value as GitTreeMode);
}

function isGitTreeType(value: string | null | undefined): value is GitTreeType {
  return value !== undefined && value !== null && GIT_TREE_TYPES.includes(value as GitTreeType);
}

/**
 * Handles push events to detect and revert unauthorized config file modifications.
 */
export async function handlePushEvent(context: Context<"push">) {
  const { logger, payload, octokit, config } = context;
  const { repository, commits, sender, ref } = payload;

  if (!commits || commits.length === 0 || !sender) {
    logger.debug("No commits or sender info in push event, skipping.");
    return;
  }

  const owner = repository.owner?.login ?? payload.organization?.login;
  const repo = repository.name;
  const defaultBranch = repository.default_branch;
  const pushedBranch = ref.replace(/^refs\/heads\//, "");

  if (!owner) {
    logger.error("Repository owner login is missing from the push payload, skipping.");
    return;
  }

  if (pushedBranch !== defaultBranch) {
    logger.debug(`Push to non-default branch (${pushedBranch}), skipping.`);
    return;
  }

  const protectedPaths = config.protectedConfigPaths || DEFAULT_CONFIG_PATHS;
  const allowedRoles = config.allowedRoles || DEFAULT_ALLOWED_ROLES;

  for (const commit of commits) {
    const allChangedFiles = [...(commit.added || []), ...(commit.modified || []), ...(commit.removed || [])];
    const modifiedConfigFiles = allChangedFiles.filter((file) => isProtectedConfigFile(file, protectedPaths));

    if (modifiedConfigFiles.length === 0) {
      continue;
    }

    logger.info(`Config file modification in commit ${commit.id}`, { files: modifiedConfigFiles, committer: sender.login });

    const isAuthorized = await isAuthorizedRole(octokit, owner, repo, sender.login, allowedRoles, logger);

    if (isAuthorized) {
      logger.info(`User ${sender.login} is authorized to modify config files.`);
      continue;
    }

    logger.error(`Unauthorized config modification by @${sender.login}. Reverting commit ${commit.id}.`);

    try {
      await revertCommit(
        octokit,
        owner,
        repo,
        commit.id,
        modifiedConfigFiles,
        sender.login,
        defaultBranch,
        logger
      );
      logger.ok(`Successfully reverted unauthorized commit ${commit.id}`);
    } catch (error) {
      logger.error(`Failed to revert commit ${commit.id}: ${error}`);
    }
  }
}

/**
 * Reverts only the protected files touched by an unauthorized commit.
 * The revert commit is created on top of the current default branch head so
 * unrelated changes from the same push are preserved.
 */
async function revertCommit(
  octokit: Context["octokit"],
  owner: string,
  repo: string,
  commitId: string,
  modifiedConfigFiles: string[],
  unauthorizedUser: string,
  defaultBranch: string,
  logger: Context["logger"]
): Promise<void> {
  const { data: commit } = await octokit.rest.repos.getCommit({
    owner,
    repo,
    ref: commitId,
  });

  const parentSha = commit.parents[0]?.sha;
  if (!parentSha) {
    logger.error(`Cannot revert commit ${commitId}: no parent commit found (possibly initial commit).`);
    return;
  }

  const { data: parentCommit } = await octokit.rest.repos.getCommit({
    owner,
    repo,
    ref: parentSha,
  });

  const {
    data: {
      object: { sha: branchHeadSha },
    },
  } = await octokit.rest.git.getRef({
    owner,
    repo,
    ref: `heads/${defaultBranch}`,
  });

  const { data: branchHeadCommit } = await octokit.rest.repos.getCommit({
    owner,
    repo,
    ref: branchHeadSha,
  });

  const { data: parentTree } = await octokit.rest.git.getTree({
    owner,
    repo,
    tree_sha: parentCommit.commit.tree.sha,
    recursive: "true",
  });

  const parentEntries = new Map(parentTree.tree.map((entry) => [entry.path, entry]));
  const protectedTreeEntries: RevertTreeEntry[] = modifiedConfigFiles.map((path) => {
    const parentEntry = parentEntries.get(path);

    if (!parentEntry?.path) {
      return { path, sha: null };
    }

    if (!parentEntry.sha || !isGitTreeMode(parentEntry.mode) || !isGitTreeType(parentEntry.type)) {
      throw new Error(`Cannot restore protected path ${path}: unsupported parent tree entry metadata.`);
    }

    return {
      path,
      mode: parentEntry.mode,
      type: parentEntry.type,
      sha: parentEntry.sha,
    };
  });

  const { data: revertTree } = await octokit.rest.git.createTree({
    owner,
    repo,
    base_tree: branchHeadCommit.commit.tree.sha,
    tree: protectedTreeEntries,
  });

  const { data: newCommit } = await octokit.rest.git.createCommit({
    owner,
    repo,
    message:
      `revert: restore protected config files after unauthorized modification by @${unauthorizedUser}\n\n` +
      `Original commit: ${commitId}\n` +
      `Protected paths restored:\n${modifiedConfigFiles.map((path) => `- ${path}`).join("\n")}`,
    tree: revertTree.sha,
    parents: [branchHeadSha],
  });

  await octokit.rest.git.updateRef({
    owner,
    repo,
    ref: `heads/${defaultBranch}`,
    sha: newCommit.sha,
  });

  logger.info(`Reverted protected files from commit ${commitId} -> new commit ${newCommit.sha}`);
}
