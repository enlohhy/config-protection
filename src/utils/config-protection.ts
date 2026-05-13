import { Context } from "../types";

/**
 * Checks if a file path matches any of the protected config file paths.
 */
export function isProtectedConfigFile(filePath: string, protectedPaths: string[]): boolean {
  return protectedPaths.some(
    (protectedPath) => filePath === protectedPath || filePath.toLowerCase() === protectedPath.toLowerCase()
  );
}

/**
 * Checks if a user has an authorized role (admin or billing_manager) in the repository.
 */
export async function isAuthorizedRole(
  octokit: Context["octokit"],
  owner: string,
  repo: string,
  username: string,
  allowedRoles: string[],
  logger: Context["logger"]
): Promise<boolean> {
  try {
    // Check repository collaborator permission
    const { data: permission } = await octokit.rest.repos.getCollaboratorPermissionLevel({
      owner,
      repo,
      username,
    });

    const role = permission.permission;
    logger.debug(`User ${username} has permission level: ${role}`);

    // admin permission maps to repository admin
    if (role === "admin" && allowedRoles.includes("admin")) {
      return true;
    }

    if (allowedRoles.includes("billing_manager")) {
      const isBillingManager = await checkBillingManager(octokit, owner, username, logger);
      if (isBillingManager) {
        return true;
      }
    }

    // Also check if the user is a maintainer (write + admin-like)
    if (role === "maintain" && allowedRoles.includes("admin")) {
      return true;
    }

    return false;
  } catch (error) {
    logger.error(`Error checking permission for user ${username}: ${error}`);
    // On error, deny by default (safe default)
    return false;
  }
}

/**
 * Checks whether a user is assigned to an organization role whose name indicates
 * billing management. GitHub's membership endpoint does not expose this role,
 * so we inspect organization roles directly when available.
 */
async function checkBillingManager(
  octokit: Context["octokit"],
  org: string,
  username: string,
  logger: Context["logger"]
): Promise<boolean> {
  try {
    await octokit.rest.orgs.get({ org });

    const { data: membership } = await octokit.rest.orgs.getMembershipForUser({ org, username });
    if (membership.role === "admin") {
      return false;
    }

    const { data: rolesResponse } = await octokit.request("GET /orgs/{org}/organization-roles", { org });
    const roles = rolesResponse.roles ?? [];
    const billingRole = roles.find((role) =>
      [role.name, role.description].some((value) => value?.toLowerCase().includes("billing manager"))
    );

    if (!billingRole) {
      logger.debug(`No billing manager organization role found for ${org}.`);
      return false;
    }

    const { data: users } = await octokit.request("GET /orgs/{org}/organization-roles/{role_id}/users", {
      org,
      role_id: billingRole.id,
    });

    return users.some((user) => user.login === username);
  } catch (error) {
    logger.debug(`Could not check billing_manager status for ${username}: ${error}`);
    return false;
  }
}
