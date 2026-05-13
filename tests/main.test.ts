import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { CommentHandler } from "@ubiquity-os/plugin-sdk";
import { Logs } from "@ubiquity-os/ubiquity-os-logger";
import dotenv from "dotenv";
import { runPlugin } from "../src";
import { Env } from "../src/types";
import { Context } from "../src/types/context";
import { isProtectedConfigFile } from "../src/utils/config-protection";
import { server } from "./__mocks__/node";

dotenv.config();

beforeAll(() => {
  server.listen();
});
afterEach(() => {
  server.resetHandlers();
  jest.clearAllMocks();
});
afterAll(() => server.close());

function resolvedAsyncMock<TResult>(value: TResult) {
  return jest.fn(async () => value);
}

function asyncMock<TArgs extends unknown[], TResult>(impl: (...args: TArgs) => Promise<TResult>) {
  return jest.fn(impl);
}

describe("isProtectedConfigFile", () => {
  const defaultPaths = [
    ".ubiquity-os.config.yml",
    ".ubiquity-os.config.yaml",
    "ubiquity-os.config.yml",
    "ubiquity-os.config.yaml",
    ".github/ubiquity-os.config.yml",
    ".github/ubiquity-os.config.yaml",
  ];

  it("Should match exact config paths", () => {
    expect(isProtectedConfigFile(".ubiquity-os.config.yml", defaultPaths)).toBe(true);
    expect(isProtectedConfigFile(".github/ubiquity-os.config.yml", defaultPaths)).toBe(true);
    expect(isProtectedConfigFile("ubiquity-os.config.yaml", defaultPaths)).toBe(true);
  });

  it("Should match case-insensitively", () => {
    expect(isProtectedConfigFile(".UBIQUITY-OS.CONFIG.YML", defaultPaths)).toBe(true);
  });

  it("Should not match non-config files", () => {
    expect(isProtectedConfigFile("src/index.ts", defaultPaths)).toBe(false);
    expect(isProtectedConfigFile("package.json", defaultPaths)).toBe(false);
    expect(isProtectedConfigFile("README.md", defaultPaths)).toBe(false);
  });
});

describe("Plugin tests", () => {
  it("Should skip non-push events", async () => {
    const context = createPushContext({
      eventName: "issue_comment.created" as "push",
      ref: "refs/heads/main",
      commits: [],
    });
    const errorSpy = jest.spyOn(context.logger, "error");
    await runPlugin(context as unknown as Context);
    expect(errorSpy).toHaveBeenCalledWith("Unsupported event: issue_comment.created");
  });

  it("Should skip pushes to non-default branches", async () => {
    const context = createPushContext({
      ref: "refs/heads/feature-branch",
      commits: [{ id: "abc123", added: [], modified: [".ubiquity-os.config.yml"], removed: [] }],
    });
    const debugSpy = jest.spyOn(context.logger, "debug");
    await runPlugin(context);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("non-default branch"));
  });

  it("Should skip when no config files are modified", async () => {
    const context = createPushContext({
      ref: "refs/heads/main",
      commits: [{ id: "abc123", added: [], modified: ["src/index.ts"], removed: [] }],
    });
    // Should complete without errors
    await runPlugin(context);
  });

  it("Should skip when no commits are present", async () => {
    const context = createPushContext({
      ref: "refs/heads/main",
      commits: [],
    });
    const debugSpy = jest.spyOn(context.logger, "debug");
    await runPlugin(context);
    expect(debugSpy).toHaveBeenCalledWith("No commits or sender info in push event, skipping.");
  });

  it("Should allow authorized admins to modify protected config", async () => {
    const context = createPushContext({
      commits: [{ id: "abc123", added: [], modified: [".ubiquity-os.config.yml"], removed: [] }],
      octokitOverrides: {
        rest: {
          repos: {
            getCollaboratorPermissionLevel: resolvedAsyncMock({ data: { permission: "admin" } }),
          },
        },
      },
    });

    await runPlugin(context);

    expect(context.octokit.rest.repos.getCollaboratorPermissionLevel).toHaveBeenCalled();
    expect(context.octokit.rest.git.createTree).not.toHaveBeenCalled();
    expect(context.octokit.rest.git.createCommit).not.toHaveBeenCalled();
  });

  it("Should revert only protected files on unauthorized config changes", async () => {
    const context = createPushContext({
      commits: [
        {
          id: "abc123",
          added: [],
          modified: [".ubiquity-os.config.yml", "src/index.ts"],
          removed: [],
        },
      ],
      octokitOverrides: {
        rest: {
          repos: {
            getCollaboratorPermissionLevel: resolvedAsyncMock({ data: { permission: "write" } }),
            getCommit: asyncMock(async ({ ref }: { ref: string }) => ({
              data: {
                parents: ref === "abc123" ? [{ sha: "parent123" }] : [],
                commit: {
                  tree: {
                    sha: ref === "parent123" ? "parent-tree" : ref === "head123" ? "head-tree" : "commit-tree",
                  },
                },
              },
            })),
          },
          git: {
            getRef: resolvedAsyncMock({ data: { object: { sha: "head123" } } }),
            getTree: resolvedAsyncMock({
              data: {
                tree: [
                  {
                    path: ".ubiquity-os.config.yml",
                    mode: "100644",
                    type: "blob",
                    sha: "parent-config-blob",
                  },
                  {
                    path: "src/index.ts",
                    mode: "100644",
                    type: "blob",
                    sha: "parent-src-blob",
                  },
                ],
              },
            }),
            createTree: resolvedAsyncMock({ data: { sha: "revert-tree" } }),
            createCommit: resolvedAsyncMock({ data: { sha: "revert-commit" } }),
            updateRef: resolvedAsyncMock({}),
          },
        },
      },
    });

    await runPlugin(context);

    expect(context.octokit.rest.git.createTree).toHaveBeenCalledWith(
      expect.objectContaining({
        base_tree: "head-tree",
        tree: [
          {
            path: ".ubiquity-os.config.yml",
            mode: "100644",
            type: "blob",
            sha: "parent-config-blob",
          },
        ],
      })
    );
    expect(context.octokit.rest.git.createCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        parents: ["head123"],
        tree: "revert-tree",
      })
    );
    expect(context.octokit.rest.git.updateRef).toHaveBeenCalled();
  });
});

function createPushContext(overrides: Partial<{
  eventName: "push";
  ref: string;
  commits: Array<{ id: string; added: string[]; modified: string[]; removed: string[] }>;
  octokitOverrides: Record<string, unknown>;
}>) {
  const commits = overrides.commits || [];
  const octokit = {
    rest: {
      repos: {
        getCollaboratorPermissionLevel: resolvedAsyncMock({ data: { permission: "write" } }),
        getCommit: resolvedAsyncMock({
          data: {
            parents: [],
            commit: {
              tree: {
                sha: "commit-tree",
              },
            },
          },
        }),
      },
      orgs: {
        get: resolvedAsyncMock({ data: {} }),
        getMembershipForUser: resolvedAsyncMock({ data: { role: "member" } }),
      },
      git: {
        getRef: resolvedAsyncMock({ data: { object: { sha: "head123" } } }),
        getTree: resolvedAsyncMock({ data: { tree: [] } }),
        createTree: resolvedAsyncMock({ data: { sha: "new-tree" } }),
        createCommit: resolvedAsyncMock({ data: { sha: "new-commit" } }),
        updateRef: resolvedAsyncMock({}),
      },
    },
    request: resolvedAsyncMock({ data: { roles: [] } }),
  };

  if (overrides.octokitOverrides) {
    mergeDeep(octokit, overrides.octokitOverrides);
  }

  return {
    eventName: overrides.eventName || "push",
    command: null,
    payload: {
      action: "completed",
      sender: {
        login: "test-user",
        id: 1,
      },
      repository: {
        name: "test-repo",
        owner: { login: "test-owner" },
        default_branch: "main",
        full_name: "test-owner/test-repo",
      },
      ref: overrides.ref || "refs/heads/main",
      commits,
      installation: { id: 1 },
      organization: { login: "test-org" },
    },
    logger: new Logs("debug"),
    config: {},
    env: {} as Env,
    octokit,
    commentHandler: new CommentHandler(),
  } as unknown as Context;
}

function mergeDeep(target: Record<string, unknown>, source: Record<string, unknown>) {
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      target[key] = mergeDeep((target[key] as Record<string, unknown>) ?? {}, value as Record<string, unknown>);
      continue;
    }

    target[key] = value;
  }

  return target;
}
