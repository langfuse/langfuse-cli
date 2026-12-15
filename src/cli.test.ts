import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parse } from "yaml";

import {
  deprecationWarning,
  assertPaginationUsage,
  callAllPages,
  extractPaginationFlags,
  operationByCommand,
  parseOperationInput,
  run,
  runApi,
  schemaOutput,
  writeResult,
} from "./cli";
import { createApiClient, prepareRequest } from "./client";
import { CliError } from "./errors";
import { compileApiContract } from "./contracts/compiler";
import * as contractLoader from "./contracts/loader";
import { loadCatalog, readVerifiedSpec } from "../conformance/src/catalog";
import { validateSchemaCases } from "../conformance/src/validation";
import type { ApiOperation } from "./contracts/types";

const catalogEntries = (await loadCatalog()).versions;
const latestSpec = catalogEntries.at(-1)!;
const skillsContract = compileApiContract(latestSpec, await readVerifiedSpec(latestSpec));

function skillManifest(name: string, contents: Record<string, string>, version = 1) {
  return {
    name, version, labels: ["production"],
    files: Object.entries(contents).map(([path, content]) => ({
      path,
      sha256Hash: createHash("sha256").update(content).digest("base64"),
      contentLength: Buffer.byteLength(content),
    })),
  };
}

async function withSkillsFixture(fn: (fixture: {
  directory: string;
  manifests: Map<string, ReturnType<typeof skillManifest>>;
  contents: Map<string, string>;
  command: (args: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
}) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "langfuse-cli-skills-"));
  const previousCwd = process.cwd();
  const previousFetch = globalThis.fetch;
  const previousExitCode = process.exitCode;
  const manifests = new Map<string, ReturnType<typeof skillManifest>>();
  const contents = new Map<string, string>();
  const catalogLoader = spyOn(contractLoader, "loadContractCatalog").mockResolvedValue({
    schemaVersion: 1,
    latest: skillsContract.apiVersion,
    versions: [{ version: skillsContract.apiVersion, sourceSha256: skillsContract.sourceSha256 }],
  });
  const apiLoader = spyOn(contractLoader, "loadApiContract").mockResolvedValue(skillsContract);
  try {
    process.chdir(directory);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/files/content")) {
        return Response.json({ data: url.searchParams.get("sha256Hashes")!.split(",").map((sha256Hash) => ({
          sha256Hash, content: contents.get(sha256Hash),
        })) });
      }
      return Response.json(manifests.get(url.pathname.split("/").at(-1)!));
    }) as typeof fetch;
    await fn({ directory, manifests, contents, command: async (args) => {
      process.exitCode = 0;
      const output = await captureOutput(() => run([
        "node", "langfuse", "--public-key", "test", "--secret-key", "test",
        "--host", "https://example.invalid", "--json", "skills", ...args,
      ]));
      return { ...output, exitCode: Number(process.exitCode ?? 0) };
    } });
  } finally {
    catalogLoader.mockRestore();
    apiLoader.mockRestore();
    process.chdir(previousCwd);
    globalThis.fetch = previousFetch;
    process.exitCode = previousExitCode ?? 0;
    await rm(directory, { recursive: true, force: true });
  }
}

describe("hosted skills commands", () => {
  for (const kind of ["absolute", "relative", "symlink"] as const) {
    test(`rejects an external lockfile destination through ${kind} paths before requests`, async () => {
      await withSkillsFixture(async ({ directory, manifests, contents, command }) => {
        const outside = await mkdtemp(join(tmpdir(), "langfuse-cli-outside-"));
        try {
          let path = join(outside, "example");
          if (kind === "relative") path = relative(directory, path);
          if (kind === "symlink") {
            await symlink(outside, "alias", "dir");
            path = "alias/example";
          }
          const manifest = skillManifest("example", { "SKILL.md": "example" });
          manifests.set("example", manifest);
          contents.set(manifest.files[0].sha256Hash, "example");
          const lock = JSON.stringify({ lockVersion: 1, skills: [
            { path, name: "example", selector: { label: "production" }, version: 1 },
          ] });
          await writeFile("langfuse-skills.lock", lock);
          let requests = 0;
          const originalFetch = globalThis.fetch;
          globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
            requests++;
            return originalFetch(...args);
          }) as typeof fetch;
          for (const action of ["install", "update"]) {
            const result = await command([action, "--lockfile", "langfuse-skills.lock"]);
            expect(result.exitCode).toBe(6);
            expect(requests).toBe(0);
            expect(await readFile(join(outside, "example/SKILL.md"), "utf8").catch(() => null)).toBeNull();
            expect(await readFile("langfuse-skills.lock", "utf8")).toBe(lock);
          }
        } finally {
          await rm(outside, { recursive: true, force: true });
        }
      });
    });
  }

  test("requires an explicit unlocked install for an external directory", async () => {
    await withSkillsFixture(async ({ manifests, contents, command }) => {
      const outside = await mkdtemp(join(tmpdir(), "langfuse-cli-outside-"));
      try {
        const manifest = skillManifest("example", { "SKILL.md": "example" });
        manifests.set("example", manifest);
        contents.set(manifest.files[0].sha256Hash, "example");
        const result = await command(["install", "example", "--directory", outside]);
        expect(result.exitCode).toBe(6);
        expect(await readFile(join(outside, "example/SKILL.md"), "utf8").catch(() => null)).toBeNull();
        await writeFile(join(outside, "langfuse-skills.lock"), "invalid lock");
        const unlocked = await command(["install", "example", "--directory", outside, "--no-lockfile"]);
        expect(unlocked.exitCode).toBe(0);
        expect(await readFile(join(outside, "example/SKILL.md"), "utf8")).toBe("example");
        expect(await readFile(join(outside, "langfuse-skills.lock"), "utf8")).toBe("invalid lock");
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  test("rejects a lock entry targeting the project directory itself", async () => {
    await withSkillsFixture(async ({ manifests, contents, command }) => {
      await mkdir("example");
      process.chdir("example");
      await writeFile("SKILL.md", "original");
      await writeFile("langfuse-skills.lock", JSON.stringify({ lockVersion: 1, skills: [
        { path: ".", name: "example", selector: { label: "production" }, version: 1 },
      ] }));
      const manifest = skillManifest("example", { "SKILL.md": "replacement" });
      manifests.set("example", manifest);
      contents.set(manifest.files[0].sha256Hash, "replacement");
      const result = await command(["install", "--force", "--lockfile", "langfuse-skills.lock"]);
      expect(result.exitCode).toBe(6);
      expect(await readFile("SKILL.md", "utf8")).toBe("original");
    });
  });

  test("bounds tag pagination and accepts a final page at the limit", async () => {
    await withSkillsFixture(async ({ command }) => {
      for (const terminates of [false, true]) {
        let requests = 0;
        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = new URL(input instanceof Request ? input.url : input.toString());
          expect(Number(url.searchParams.get("page"))).toBe(++requests);
          if (requests > 100) throw new Error("Unbounded pagination");
          return Response.json({ data: [], meta: { hasNextPage: !terminates || requests < 100 } });
        }) as typeof fetch;
        const result = await command(["install", "--tag", "example"]);
        expect(result.exitCode).toBe(terminates ? 0 : 7);
        expect(requests).toBe(100);
        expect(result.stdout).toBe(terminates ? "[]\n" : "");
      }
    });
  });

  for (const paths of [["scripts/A.txt", "scripts/a.txt"], ["Scripts/a.txt", "scripts/b.txt"]]) {
    test(`handles filesystem aliases without losing files: ${paths.join(", ")}`, async () => {
      await withSkillsFixture(async ({ directory, manifests, contents, command }) => {
        await writeFile("CaseProbe", "probe");
        const caseInsensitive = await readFile("caseprobe", "utf8").then(() => true, () => false);
        const destination = join(directory, ".agents/skills/example");
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, "SKILL.md"), "original");
        const files = { "SKILL.md": "replacement", [paths[0]]: "first", [paths[1]]: "second" };
        const manifest = skillManifest("example", files);
        manifests.set("example", manifest);
        for (const [path, content] of Object.entries(files)) {
          contents.set(manifest.files.find((file) => file.path === path)!.sha256Hash, content);
        }
        const result = await command(["install", "example", "--force", "--no-lockfile"]);
        if (caseInsensitive) {
          expect(result.exitCode).toBe(7);
          expect(await readFile(join(destination, "SKILL.md"), "utf8")).toBe("original");
        } else {
          expect(result.exitCode).toBe(0);
          for (const [path, content] of Object.entries(files)) {
            expect(await readFile(join(destination, path), "utf8")).toBe(content);
          }
        }
      });
    });
  }

  for (const args of [["update", "--force"], ["update", "parent", "--force"], ["install", "parent", "--force"]]) {
    test(`preserves nested recorded installations on ${args.join(" ")}`, async () => {
      await withSkillsFixture(async ({ directory, manifests, contents, command }) => {
        const parent = ".agents/skills/parent";
        const child = `${parent}/references/child`;
        await mkdir(child, { recursive: true });
        await writeFile(`${parent}/SKILL.md`, "parent original");
        await writeFile(`${child}/SKILL.md`, "child original");
        const lock = JSON.stringify({ lockVersion: 1, skills: [
          { path: parent, name: "parent", selector: { label: "production" }, version: 1 },
          { path: child, name: "child", selector: { label: "production" }, version: 1 },
        ] });
        await writeFile("langfuse-skills.lock", lock);
        for (const name of ["parent", "child"]) {
          const manifest = skillManifest(name, { "SKILL.md": `${name} replacement` }, 2);
          manifests.set(name, manifest);
          contents.set(manifest.files[0].sha256Hash, `${name} replacement`);
        }
        const result = await command([...args, "--lockfile", "langfuse-skills.lock"]);
        expect(result.exitCode).toBe(6);
        expect(await readFile(join(directory, parent, "SKILL.md"), "utf8")).toBe("parent original");
        expect(await readFile(join(directory, child, "SKILL.md"), "utf8")).toBe("child original");
        expect(await readFile("langfuse-skills.lock", "utf8")).toBe(lock);
      });
    });
  }

  test("rejects a nested install through a symlink to a recorded parent", async () => {
    await withSkillsFixture(async ({ directory, manifests, contents, command }) => {
      const parent = ".agents/skills/parent";
      await mkdir(parent, { recursive: true });
      await writeFile(`${parent}/SKILL.md`, "original");
      await symlink(join(directory, parent), "alias", "dir");
      await writeFile("langfuse-skills.lock", JSON.stringify({ lockVersion: 1, skills: [
        { path: parent, name: "parent", selector: { label: "production" }, version: 1 },
      ] }));
      const manifest = skillManifest("child", { "SKILL.md": "child" });
      manifests.set("child", manifest);
      contents.set(manifest.files[0].sha256Hash, "child");
      const result = await command(["install", "child", "--directory", "alias/references", "--lockfile", "langfuse-skills.lock"]);
      expect(result.exitCode).toBe(6);
      expect(result.stderr).toContain("overlap");
      expect(await readFile(`${parent}/SKILL.md`, "utf8")).toBe("original");
    });
  });

  test("installs and updates a skill named help", async () => {
    await withSkillsFixture(async ({ manifests, contents, command }) => {
      for (const version of [1, 2]) {
        const content = `help version ${version}`;
        const manifest = skillManifest("help", { "SKILL.md": content }, version);
        manifests.set("help", manifest);
        contents.set(manifest.files[0].sha256Hash, content);
        const result = await command(version === 1 ? ["install", "help"] : ["update", "help", "--force"]);
        expect(result.exitCode).toBe(0);
        expect(await readFile(".agents/skills/help/SKILL.md", "utf8")).toBe(content);
      }
      const result = await command(["install", "help"]);
      expect(JSON.parse(result.stdout).status).toBe("unchanged");
      expect((await command(["install", "--help"])).stdout).toContain("Usage:");
    });
  });

  test("distinguishes invalid successful responses from HTTP errors", async () => {
    await withSkillsFixture(async ({ command }) => {
      for (const [response, expected] of [
        [new Response("not-json", { status: 200 }), 7],
        [Response.json({ name: "example", files: [] }), 7],
        [Response.json({ message: "missing" }, { status: 404 }), 5],
      ] as const) {
        globalThis.fetch = (async () => response) as typeof fetch;
        expect((await command(["install", "example", "--no-lockfile"])).exitCode).toBe(expected);
      }
    });
  });

  test("rejects mismatched skill selectors before downloads or writes", async () => {
    await withSkillsFixture(async ({ manifests, contents, command }) => {
      const content = "---\nname: example\ndescription: Example skill\n---\nOriginal";
      const manifest = skillManifest("example", { "SKILL.md": content });
      manifests.set("example", manifest);
      contents.set(manifest.files[0].sha256Hash, content);
      expect((await command(["install", "example"])).exitCode).toBe(0);
      const lockfile = ".agents/skills/langfuse-skills.lock";
      const lock = await readFile(lockfile, "utf8");
      let requests = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        requests++;
        return originalFetch(...args);
      }) as typeof fetch;

      for (const { args, response, message } of [
        {
          args: ["install", "example@1", "--force"],
          response: { ...manifest, version: 99 },
          message: "Requested example@1; server returned version 99",
        },
        {
          args: ["update", "--force"],
          response: { ...manifest, labels: ["staging"] },
          message: 'Requested example@production; server returned labels ["staging"]',
        },
        {
          args: ["push", ".agents/skills/example"],
          response: manifest,
          message: 'Requested example@latest; server returned labels ["production"]',
        },
      ]) {
        manifests.set("example", response);
        requests = 0;
        const result = await command(args);
        expect(result.exitCode).toBe(7);
        expect(result.stderr).toContain(message);
        expect(requests).toBe(1);
        expect(await readFile(".agents/skills/example/SKILL.md", "utf8")).toBe(content);
        expect(await readFile(lockfile, "utf8")).toBe(lock);
      }
    });
  });

  test("restores the locked version after its label moves", async () => {
    await withSkillsFixture(async ({ manifests, contents, command }) => {
      const manifest = skillManifest("example", { "SKILL.md": "original" });
      manifests.set("example", manifest);
      contents.set(manifest.files[0].sha256Hash, "original");
      expect((await command(["install", "example"])).exitCode).toBe(0);
      const lockfile = ".agents/skills/langfuse-skills.lock";
      const lock = await readFile(lockfile, "utf8");
      await rm(".agents/skills/example", { recursive: true });
      manifests.set("example", { ...manifest, labels: [] });

      expect((await command(["install"])).exitCode).toBe(0);
      expect(await readFile(".agents/skills/example/SKILL.md", "utf8")).toBe("original");
      expect(await readFile(lockfile, "utf8")).toBe(lock);
    });
  });

  test("push previews and uploads the same Git-selected files", async () => {
    await withSkillsFixture(async ({ directory, command }) => {
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], { cwd: directory });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      };
      git("init", "--quiet", "--template=");
      git("config", "core.excludesFile", "/dev/null");
      await mkdir("skills/example/private", { recursive: true });
      await mkdir("skills/ignored", { recursive: true });
      await writeFile(".gitignore", "credentials.json\ntracked.json\nprivate/\nskills/ignored/\n");
      await writeFile("skills/example/SKILL.md", "---\nname: example\ndescription: Example\n---\nSkill");
      await writeFile("skills/example/reference.md", "reference");
      await writeFile("skills/example/tracked.json", "tracked fixture");
      git("add", "--force", "skills/example/tracked.json");
      await writeFile("skills/example/tracked.json", "edited tracked fixture");
      await writeFile("skills/example/credentials.json", "synthetic secret");
      await writeFile("skills/example/.gitignore", "local.yaml\n");
      await writeFile("skills/example/local.yaml", "synthetic secret");
      await writeFile("skills/example/private/invalid.bin", "\0");
      await writeFile("skills/ignored/SKILL.md", "must not be read");
      const uploads: Array<Array<{ path: string; content: string }>> = [];
      globalThis.fetch = (async (_input, init) => {
        if (init?.method === "POST") {
          const { files } = JSON.parse(String(init.body));
          uploads.push(files);
          return Response.json(skillManifest("example", Object.fromEntries(files.map((file: { path: string; content: string }) => [file.path, file.content]))));
        }
        return Response.json({ code: "resource_not_found", message: "missing" }, { status: 404 });
      }) as typeof fetch;

      const args = ["push", ".", "--recursive", "--no-lockfile"];
      const preview = await command([...args, "--dry-run"]);
      expect(preview.exitCode).toBe(0);
      const [selection] = JSON.parse(preview.stdout);
      expect(JSON.parse(preview.stdout)).toHaveLength(1);
      expect(selection.included).toEqual(["SKILL.md", "reference.md", "tracked.json"]);
      expect(selection.excluded).toEqual([
        { path: ".gitignore", reason: "git-metadata" },
        { path: "credentials.json", reason: "gitignore" },
        { path: "local.yaml", reason: "gitignore" },
        { path: "private/", reason: "gitignore" },
      ]);
      expect(preview.stderr).toContain("Git-ignored");
      expect(uploads).toHaveLength(0);
      expect((await command(args)).exitCode).toBe(0);
      expect(uploads).toHaveLength(1);
      expect(uploads[0].map((file) => file.path)).toEqual(selection.included);
      expect(uploads[0].find((file) => file.path === "tracked.json")!.content).toBe("edited tracked fixture");
    });
  });

  test("push supports explicit file and directory exclusions outside Git", async () => {
    await withSkillsFixture(async ({ manifests, command }) => {
      await mkdir("example/private", { recursive: true });
      const content = "---\nname: example\ndescription: Example\n---\nSkill";
      await writeFile("example/SKILL.md", content);
      await writeFile("example/credentials.json", "synthetic secret");
      await writeFile("example/private/invalid.bin", "\0");
      await writeFile("example/private-notes.md", "public reference");
      manifests.set("example", { ...skillManifest("example", { "SKILL.md": content }), labels: ["latest"] });
      const args = ["push", "example", "--exclude", "./credentials.json", "--exclude", "private/", "--dry-run"];
      const preview = await command(args);
      expect(preview.exitCode).toBe(0);
      expect(JSON.parse(preview.stdout)).toMatchObject({
        included: ["SKILL.md", "private-notes.md"],
        excluded: [{ path: "credentials.json", reason: "exclude" }, { path: "private/", reason: "exclude" }],
      });
      const missingRoot = await command([...args, "--exclude", "SKILL.md"]);
      expect(missingRoot.exitCode).toBe(6);
      expect(missingRoot.stderr).toContain("root SKILL.md");
      expect((await command([...args, "--exclude", "../outside"])).exitCode).toBe(2);
    });
  });

  test("escapes terminal controls in skill errors and recursive skip diagnostics", async () => {
    await withSkillsFixture(async ({ command }) => {
      const filename = "invalid-\x1b]52;c;dGVzdA==\x07\x9b31m\r\nforged.md";
      const escaped = "invalid-\\u001b]52;c;dGVzdA==\\u0007\\u009b31m\\u000d\\u000aforged.md";
      await mkdir("example");
      await writeFile("example/SKILL.md", "---\nname: example\ndescription: Example\n---\nSkill");
      await writeFile(join("example", filename), "untrusted");
      await symlink("example/SKILL.md", `link-${filename}`);
      let requests = 0;
      globalThis.fetch = (async () => { requests++; return Response.json({}); }) as typeof fetch;

      const failure = await command(["push", "example", "--no-lockfile"]);
      expect(failure.exitCode).toBe(6);
      expect(failure.stderr).toContain(`Invalid skill file path: ${escaped}`);
      expect(failure.stderr.trimEnd()).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);

      process.exitCode = 0;
      const recursive = await captureOutput(() => run([
        "node", "langfuse", "--public-key", "test", "--secret-key", "test",
        "--host", "https://example.invalid", "skills", "push", ".", "--recursive", "--no-lockfile",
      ]));
      expect(process.exitCode).toBe(0);
      expect(recursive.stdout).toContain(`Invalid skill file path: ${escaped}`);
      expect(recursive.stderr).toContain(`link-${escaped}: symlinks are not supported`);
      expect(recursive.stdout.trimEnd()).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      expect(recursive.stderr.trimEnd()).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);

      const json = await command(["push", ".", "--recursive", "--no-lockfile"]);
      expect(JSON.parse(json.stdout)[0].message).toContain(filename);
      expect(json.stdout.trimEnd()).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      expect(requests).toBe(0);
    });
  });

  test("push stops before requests when Git inspection fails", async () => {
    await withSkillsFixture(async ({ command }) => {
      await mkdir("example");
      await writeFile("example/SKILL.md", "---\nname: example\ndescription: Example\n---\nSkill");
      await writeFile("example/.git", "gitdir: missing-git-directory\n");
      let requests = 0;
      globalThis.fetch = (async () => { requests++; return Response.json({}); }) as typeof fetch;
      for (const args of [["push", "example"], ["push", ".", "--recursive"]]) {
        const result = await command(args);
        expect(result.exitCode).toBe(6);
        expect(result.stderr).toContain("Cannot apply Git ignore rules");
        expect(requests).toBe(0);
      }
    });
  });

  test("preserves installed content when a download fails its checksum", async () => {
    await withSkillsFixture(async ({ manifests, contents, command }) => {
      await mkdir(".agents/skills/example", { recursive: true });
      await writeFile(".agents/skills/example/SKILL.md", "original");
      const manifest = skillManifest("example", { "SKILL.md": "correct" });
      manifests.set("example", manifest);
      contents.set(manifest.files[0].sha256Hash, "wrong!!");
      const result = await command(["install", "example", "--force", "--no-lockfile"]);
      expect(result.exitCode).toBe(7);
      expect(result.stderr).toContain("checksum mismatch");
      expect(await readFile(".agents/skills/example/SKILL.md", "utf8")).toBe("original");
    });
  });
});

async function captureOutput(
  fn: () => Promise<void>,
): Promise<{ stdout: string; stderr: string }> {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  process.stdout.write = ((chunk: any) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: any) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  try {
    await fn();
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }

  return {
    stdout: stdoutChunks.join(""),
    stderr: stderrChunks.join(""),
  };
}

describe("langfuse get-skill", () => {
  test("prints manual download instructions when github is blocked", async () => {
    const originalFetch = globalThis.fetch;
    const originalExitCode = process.exitCode;

    globalThis.fetch = (async (): Promise<Response> => {
      throw new Error("network blocked");
    }) as typeof fetch;

    process.exitCode = undefined;

    try {
      const output = await captureOutput(() =>
        run(["node", "langfuse", "get-skill"]),
      );

      expect(output.stdout).toBe("");
      expect(output.stderr).toContain(
        "Failed to fetch the latest Langfuse skill from GitHub.",
      );
      expect(output.stderr).toContain(
        "This environment may block direct GitHub access.",
      );
      expect(output.stderr).toContain(
        "https://raw.githubusercontent.com/langfuse/skills/main/skills/langfuse/SKILL.md",
      );
      expect(output.stderr).toContain("network blocked");
      expect(process.exitCode).toBe(4);
    } finally {
      globalThis.fetch = originalFetch;
      process.exitCode = originalExitCode ?? 0;
    }
  });
});

describe("operation input parsing", () => {
  const promptGet: ApiOperation = {
    key: "GET /api/public/v2/prompts/{promptName}",
    operationId: "prompts_get",
    method: "GET",
    path: "/api/public/v2/prompts/{promptName}",
    auth: { required: false, schemes: [] },
    command: {
      resource: "prompts",
      action: "get",
    },
    pathParameterOrder: ["promptName"],
    parameters: [
      {
        location: "path",
        name: "promptName",
        cliName: "prompt-name",
        required: true,
        style: "simple",
        explode: false,
        kind: "string",
      },
      {
        location: "query",
        name: "resolve",
        cliName: "resolve",
        required: false,
        style: "form",
        explode: true,
        kind: "boolean",
      },
    ],
  };

  test("does not consume a positional after a bare boolean flag", async () => {
    const input = await parseOperationInput(promptGet, [
      "--resolve",
      "my-prompt-name",
    ]);

    expect(input.path.promptName).toBe("my-prompt-name");
    expect(input.query.resolve).toBe(true);
  });

  test("does not consume a positional after a negated boolean flag", async () => {
    const input = await parseOperationInput(promptGet, [
      "--no-resolve",
      "my-prompt-name",
    ]);

    expect(input.path.promptName).toBe("my-prompt-name");
    expect(input.query.resolve).toBe(false);
  });

  test("accepts an explicit inline boolean before a positional", async () => {
    const input = await parseOperationInput(promptGet, [
      "--resolve=false",
      "my-prompt-name",
    ]);

    expect(input.path.promptName).toBe("my-prompt-name");
    expect(input.query.resolve).toBe(false);
  });

  test("resolves contract-declared parameter flag aliases", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      parameters: [
        ...promptGet.parameters,
        {
          location: "query",
          name: "version",
          cliName: "version",
          cliAliases: ["prompt-version"],
          required: false,
          style: "form",
          explode: true,
          kind: "number",
        },
      ],
    };
    const input = await parseOperationInput(operation, [
      "my-prompt-name",
      "--prompt-version",
      "2",
    ]);

    expect(input.query.version).toBe(2);

    // Missing-value errors must name the flag the user actually typed,
    // not the canonical cliName the alias resolves to.
    await expect(
      parseOperationInput(operation, ["my-prompt-name", "--prompt-version"]),
    ).rejects.toThrow("--prompt-version requires a value");
  });

  test("preserves the item type of array request-body flags", async () => {
    const contract = compileApiContract(
      { version: "test", ref: "test", sha256: "test" },
      `openapi: 3.0.3
info:
  title: Test
  version: test
paths:
  /models:
    put:
      operationId: models_put
      tags: [Models]
      deprecated: true
      security: []
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                customModels:
                  type: array
                  items:
                    type: string
      responses:
        "200":
          description: OK
`,
    );
    const operation = contract.operations[0];
    const field = operation.requestBody?.fields.find(
      (candidate) => candidate.name === "customModels",
    );

    expect(operation.deprecated).toBe(true);
    expect(field?.itemKind).toBe("string");
    expect(field?.cliName).toBe("custom-models");
    expect(
      await parseOperationInput(operation, ["--custom-models", "123"]),
    ).toMatchObject({ body: { customModels: ["123"] } });
  });

  test("warns about deprecated operations with replacement guidance", () => {
    const operation: ApiOperation = {
      ...promptGet,
      deprecated: true,
      description: "**Deprecated.** Use `GET /api/public/v3/prompts` instead.",
    };

    expect(deprecationWarning(operation, "4.10.0")).toBe(
      'Warning: "prompts get" (GET /api/public/v2/prompts/{promptName}) is deprecated in API 4.10.0. Use `GET /api/public/v3/prompts` instead.',
    );
    expect(deprecationWarning(promptGet, "4.10.0")).toBeUndefined();

    const schema = schemaOutput({
      schemaVersion: 1,
      apiVersion: "4.10.0",
      sourceSha256: "test",
      operations: [operation],
    });
    expect(schema.resources[0].actions[0].deprecated).toBe(true);
  });

  test("rejects nested body flags without consuming a positional", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      key: "PATCH /api/public/widgets/{widgetId}",
      operationId: "widgets_update",
      method: "PATCH",
      path: "/api/public/widgets/{widgetId}",
      command: {
        resource: "widgets",
        action: "update",
      },
      pathParameterOrder: ["widgetId"],
      parameters: [
        {
          location: "path",
          name: "widgetId",
          cliName: "widget-id",
          required: true,
          style: "simple",
          explode: false,
          kind: "string",
        },
      ],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: true,
        fields: [
          {
            name: "chartConfig",
            cliName: "chart-config",
            required: false,
            kind: "object",
          },
        ],
      },
    };

    await expect(
      parseOperationInput(operation, [
        "--chart-config.show_value_labels",
        "widget-123",
      ]),
    ).rejects.toThrow(
      "Nested body option --chart-config.show_value_labels is unsupported; pass --chart-config with a JSON object or use --body-json",
    );

    expect(
      await parseOperationInput(operation, [
        "widget-123",
        "--chart-config",
        '{"show_value_labels":true}',
      ]),
    ).toMatchObject({
      path: { widgetId: "widget-123" },
      body: { chartConfig: { show_value_labels: true } },
    });
  });

  test("preserves an explicit null complete body", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      key: "POST /api/public/widgets",
      operationId: "widgets_create",
      method: "POST",
      path: "/api/public/widgets",
      command: {
        resource: "widgets",
        action: "create",
      },
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: false,
        fields: [],
      },
    };

    expect(await parseOperationInput(operation, ["--body-json", "null"])).toEqual({
      path: {},
      query: {},
      headers: {},
      cookies: {},
      body: null,
    });
  });

  test("uses last-wins for repeated scalar body flags and appends arrays", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      key: "POST /api/public/widgets",
      operationId: "widgets_create",
      method: "POST",
      path: "/api/public/widgets",
      command: { resource: "widgets", action: "create" },
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: true,
        fields: [
          { name: "content", cliName: "content", required: true, kind: "string" },
          {
            name: "tags",
            cliName: "tags",
            required: false,
            kind: "array",
            itemKind: "string",
          },
        ],
      },
    };

    expect(
      await parseOperationInput(operation, [
        "--content",
        "first",
        "--content",
        "second",
        "--tags",
        "one",
        "--tags",
        "two",
      ]),
    ).toMatchObject({
      body: { content: "second", tags: ["one", "two"] },
    });
  });

  test("body-channel usage errors include a shape hint", async () => {
    const operation: ApiOperation = {
      ...promptGet,
      key: "POST /api/public/v2/prompts",
      operationId: "prompts_create",
      method: "POST",
      path: "/api/public/v2/prompts",
      command: { resource: "prompts", action: "create" },
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: false,
        union: true,
        fields: [
          { name: "name", cliName: "name", required: true, kind: "string" },
          {
            name: "prompt",
            cliName: "prompt",
            required: true,
            kind: "array",
            itemKind: "object",
          },
          {
            name: "type",
            cliName: "type",
            required: true,
            kind: "string",
            enum: ["chat", "text"],
          },
          {
            name: "labels",
            cliName: "labels",
            required: false,
            kind: "array",
            itemKind: "string",
          },
        ],
      },
    };
    const hint = `--body-json '{"name":"…","prompt":[…],"type":"chat|text"}'`;
    try {
      await parseOperationInput(operation, ["--type", "text"]);
      throw new Error("expected a usage error");
    } catch (error) {
      expect((error as Error).message).toContain(
        "requires --body-json or --body-file",
      );
      expect((error as Error).message).toContain(hint);
      expect((error as Error).message).toContain("union body");
    }
    try {
      await parseOperationInput(operation, []);
      throw new Error("expected a usage error");
    } catch (error) {
      expect((error as Error).message).toContain("requires a request body");
      expect((error as Error).message).toContain(hint);
    }

    const previousExitCode = process.exitCode;
    const catalogLoader = spyOn(contractLoader, "loadContractCatalog").mockResolvedValue({
      schemaVersion: 1,
      latest: skillsContract.apiVersion,
      versions: [{ version: skillsContract.apiVersion, sourceSha256: skillsContract.sourceSha256 }],
    });
    const apiLoader = spyOn(contractLoader, "loadApiContract").mockResolvedValue({
      ...skillsContract, operations: [operation],
    });
    try {
      for (const args of [["--type", "text"], []]) {
        process.exitCode = 0;
        const output = await captureOutput(() => run([
          "node", "langfuse", "--public-key", "test", "--secret-key", "test",
          "--host", "https://example.invalid", "api", "prompts", "create", ...args,
        ]));
        expect(process.exitCode).toBe(2);
        expect(output.stderr).toContain(`, e.g.\n\n  ${hint}\n\n(union body:`);
        expect(output.stderr).not.toContain("\\u000a");
      }
    } finally {
      catalogLoader.mockRestore();
      apiLoader.mockRestore();
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("discriminated unions parse field flags against the selected variant", async () => {
    const nameField = { name: "name", cliName: "name", required: true, kind: "string" as const };
    const typeField = (value: string) => ({
      name: "type",
      cliName: "type",
      required: true,
      kind: "string" as const,
      enum: [value],
    });
    const operation: ApiOperation = {
      ...promptGet,
      key: "POST /api/public/v2/prompts",
      operationId: "prompts_create",
      method: "POST",
      path: "/api/public/v2/prompts",
      command: { resource: "prompts", action: "create" },
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: false,
        union: true,
        discriminator: {
          field: "type",
          cliName: "type",
          variants: {
            text: [
              nameField,
              { name: "prompt", cliName: "prompt", required: true, kind: "string" },
              { name: "config", cliName: "config", required: false, kind: "any" },
              typeField("text"),
            ],
            chat: [
              nameField,
              {
                name: "prompt",
                cliName: "prompt",
                required: true,
                kind: "array",
                itemKind: "object",
              },
              typeField("chat"),
            ],
          },
        },
        fields: [nameField],
      },
    };

    // text variant: prompt stays a string
    expect(
      await parseOperationInput(operation, [
        "--type", "text", "--name", "hi", "--prompt", "lol",
      ]),
    ).toMatchObject({ body: { type: "text", name: "hi", prompt: "lol" } });

    // chat variant: whole JSON array sets the field
    expect(
      await parseOperationInput(operation, [
        "--type", "chat", "--name", "hi",
        "--prompt", '[{"role":"user","content":"hi"}]',
      ]),
    ).toMatchObject({
      body: { type: "chat", prompt: [{ role: "user", content: "hi" }] },
    });

    // chat variant: repeated flags append items
    expect(
      await parseOperationInput(operation, [
        "--type", "chat", "--name", "hi",
        "--prompt", '{"role":"system","content":"a"}',
        "--prompt", '{"role":"user","content":"b"}',
      ]),
    ).toMatchObject({
      body: {
        prompt: [
          { role: "system", content: "a" },
          { role: "user", content: "b" },
        ],
      },
    });

    // variant required fields are enforced
    await expect(
      parseOperationInput(operation, ["--type", "text", "--name", "hi"]),
    ).rejects.toThrow("Missing required body option(s): --prompt");

    // missing and invalid discriminators
    await expect(
      parseOperationInput(operation, ["--name", "hi"]),
    ).rejects.toThrow("field flags require --type (one of: text, chat)");
    await expect(
      parseOperationInput(operation, ["--type", "banana"]),
    ).rejects.toThrow('--type must be one of: text, chat (got "banana")');

    // the lossless channel bypasses variant parsing entirely
    expect(
      await parseOperationInput(operation, ["--body-json", '{"type":"text"}']),
    ).toMatchObject({ body: { type: "text" } });

    // "any" fields (unconstrained schemas like prompt config) keep
    // structured JSON values instead of stringifying them
    expect(
      await parseOperationInput(operation, [
        "--type", "text", "--name", "hi", "--prompt", "lol",
        "--config", '{"temperature":0}',
      ]),
    ).toMatchObject({ body: { config: { temperature: 0 } } });
    expect(
      await parseOperationInput(operation, [
        "--type", "text", "--name", "hi", "--prompt", "lol",
        "--config", "plain",
      ]),
    ).toMatchObject({ body: { config: "plain" } });

    // whole-array values are validated per item, like the repeated form
    await expect(
      parseOperationInput(operation, [
        "--type", "chat", "--name", "hi", "--prompt", "[1]",
      ]),
    ).rejects.toThrow("--prompt: array item 0 must be an object");

    // array values append to accumulated items in either order
    expect(
      await parseOperationInput(operation, [
        "--type", "chat", "--name", "hi",
        "--prompt", '{"role":"system","content":"a"}',
        "--prompt", '[{"role":"user","content":"b"}]',
      ]),
    ).toMatchObject({
      body: {
        prompt: [
          { role: "system", content: "a" },
          { role: "user", content: "b" },
        ],
      },
    });

    // discriminator flag plus the lossless channel is an explicit error,
    // not a contradictory fallthrough
    await expect(
      parseOperationInput(operation, ["--type", "text", "--body-json", '{"x":1}']),
    ).rejects.toThrow("Do not mix --body-json/--body-file with body field flags");
  });

  test("resolves tag and version command aliases", () => {
    const operation: ApiOperation = {
      ...promptGet,
      operationId: "scoresV3_getManyV3",
      path: "/api/public/v3/scores",
      command: {
        resource: "scores",
        action: "list",
        aliases: [
          { resource: "scores-v3", action: "list", source: "tag" },
        ],
      },
    };
    const contract = {
      schemaVersion: 1 as const,
      apiVersion: "4.10.0",
      sourceSha256: "test",
      operations: [operation],
    };

    expect(operationByCommand(contract, "scores-v3", "list")).toBe(operation);
  });
});

describe("score creation examples", () => {
  for (const entry of catalogEntries) {
    test(`help and missing-body hints match the ${entry.version} request schema`, async () => {
      const raw = await readVerifiedSpec(entry);
      const document = parse(raw, { maxAliasCount: 100_000 });
      const contract = compileApiContract(entry, raw);
      const operation = contract.operations.find(
        (candidate) => candidate.method === "POST" && candidate.path === "/api/public/scores",
      )!;
      const apiLoader = spyOn(contractLoader, "loadApiContract").mockResolvedValue(contract);
      try {
        const output = await captureOutput(() => runApi({
          host: "https://example.invalid",
          apiVersion: entry.version,
          timeoutMs: 1_000,
          json: false,
          curl: false,
          showSecrets: false,
        }, [operation.command.resource, operation.command.action, "--help"], {
          schemaVersion: 1,
          latest: entry.version,
          versions: [{ version: entry.version, sourceSha256: entry.sha256 }],
        }));
        const example = output.stdout.match(/--body-json '([^']+)'/)?.[1];
        expect(example).toBeDefined();
        expect(output.stdout).toContain(`langfuse --api-version ${entry.version} api`);
        const input = await parseOperationInput(operation, ["--body-json", example!]);
        const validation = validateSchemaCases(document, [{
          label: "score help example",
          schema: document.paths[operation.path].post.requestBody.content["application/json"].schema,
          value: input.body!,
        }]);
        expect(validation.errors).toEqual([]);
        expect(validation.valid).toBe(true);
        const request = prepareRequest({
          host: "https://example.invalid", publicKey: "test", secretKey: "test", timeoutMs: 1_000,
        }, operation, input);
        expect(request.method).toBe("POST");
        expect(request.url.pathname).toBe("/api/public/scores");
        expect(request.body).toBe(example);
        await expect(parseOperationInput(operation, [])).rejects.toThrow(example!);
      } finally {
        apiLoader.mockRestore();
      }
    });
  }
});

describe("API version reporting", () => {
  const catalog = {
    schemaVersion: 1 as const,
    latest: "4.10.0",
    versions: [
      { version: "3.150.0", sourceSha256: "old" },
      { version: "3.216.0", sourceSha256: "new" },
      { version: "4.10.0", sourceSha256: "latest" },
    ],
  };
  const config = {
    host: "http://localhost:3000",
    timeoutMs: 1_000,
    json: false,
    curl: false,
    showSecrets: false,
  };

  test("lists bundled snapshots even with a v3 selector on Cloud", async () => {
    const output = await captureOutput(() =>
      runApi(
        { ...config, host: "https://cloud.langfuse.com", apiVersion: "3" },
        ["versions", "list"],
        catalog,
      ),
    );
    expect(output.stdout).toBe("3.150.0\n3.216.0\n4.10.0\n");
  });

  test("versions current prints the resolved major selection", async () => {
    const output = await captureOutput(() =>
      runApi({ ...config, apiVersion: "3" }, ["versions", "current"], catalog),
    );

    expect(output.stdout).toBe("3.216.0\n");
    expect(output.stderr).toBe("");
  });

  test("versions current resolves auto instead of echoing it", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (): Promise<Response> =>
      Response.json({ version: "3.216.1" })) as typeof fetch;
    try {
      const output = await captureOutput(() =>
        runApi(
          { ...config, apiVersion: "auto" },
          ["versions", "current"],
          catalog,
        ),
      );
      expect(output.stdout).toBe("3.216.0\n");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("versions current rejects invalid selectors", async () => {
    await expect(
      runApi(
        { ...config, apiVersion: "bogus" },
        ["versions", "current"],
        catalog,
      ),
    ).rejects.toThrow("Unknown API version bogus");
  });
});

describe("pagination with --all", () => {
  const listOperation = (pagination: "page" | "cursor"): ApiOperation => ({
    key: "GET /api/public/widgets",
    operationId: "widgets_list",
    method: "GET",
    path: "/api/public/widgets",
    pagination,
    auth: { required: false, schemes: [] },
    command: { resource: "widgets", action: "list" },
    pathParameterOrder: [],
    parameters: [],
  });

  const stubClient = (responses: Array<Record<string, unknown>>) => {
    const calls: Record<string, unknown>[] = [];
    let index = 0;
    return {
      calls,
      call: async (_operation: ApiOperation, input: { query: Record<string, unknown> }) => {
        calls.push(structuredClone(input.query));
        const body = responses[Math.min(index++, responses.length - 1)];
        return { status: 200, headers: {}, body, ok: true } as const;
      },
    };
  };

  test("extracts --all and --max-items and validates usage", () => {
    const flags = extractPaginationFlags(["--limit", "5", "--all", "--max-items", "20"]);
    expect(flags).toEqual({ tokens: ["--limit", "5"], all: true, maxItems: 20 });
    expect(() =>
      assertPaginationUsage(listOperation("page"), { tokens: [], all: false, maxItems: 5 }, false),
    ).toThrow("--max-items requires --all");
    expect(() =>
      assertPaginationUsage(
        { ...listOperation("page"), pagination: undefined },
        { tokens: [], all: true },
        false,
      ),
    ).toThrow("not a paginated list operation");
    expect(() =>
      assertPaginationUsage(listOperation("page"), { tokens: [], all: true }, true),
    ).toThrow("--all cannot be combined with --curl");
  });

  test("follows page-based pagination to the last page", async () => {
    const client = stubClient([
      { data: [1, 2], meta: { page: 1, totalPages: 3, totalItems: 5 } },
      { data: [3, 4], meta: { page: 2, totalPages: 3, totalItems: 5 } },
      { data: [5], meta: { page: 3, totalPages: 3, totalItems: 5 } },
    ]);
    const input = { path: {}, query: {}, headers: {}, cookies: {} };
    const result = await callAllPages(client, listOperation("page"), input);
    expect(result.body).toEqual({
      data: [1, 2, 3, 4, 5],
      meta: { pages: 3, fetchedItems: 5, totalItems: 5, truncated: false },
    });
    expect(client.calls.map((query) => query.page)).toEqual([1, 2, 3]);
  });

  test("follows cursors until the server stops returning one", async () => {
    const client = stubClient([
      { data: ["a"], meta: { cursor: "next-1" } },
      { data: ["b"], meta: { cursor: "next-2" } },
      { data: ["c"], meta: {} },
    ]);
    const input = { path: {}, query: {}, headers: {}, cookies: {} };
    const result = await callAllPages(client, listOperation("cursor"), input);
    expect(result.body).toEqual({
      data: ["a", "b", "c"],
      meta: { pages: 3, fetchedItems: 3, truncated: false },
    });
    expect(client.calls.map((query) => query.cursor)).toEqual([
      undefined,
      "next-1",
      "next-2",
    ]);
  });

  test("caps items at --max-items and reports truncation", async () => {
    const client = stubClient([
      { data: [1, 2, 3], meta: { page: 1, totalPages: 9, totalItems: 27 } },
    ]);
    const input = { path: {}, query: {}, headers: {}, cookies: {} };
    const result = await callAllPages(client, listOperation("page"), input, 2);
    expect(result.body).toEqual({
      data: [1, 2],
      meta: { pages: 1, fetchedItems: 2, totalItems: 27, truncated: true },
    });
  });

  test("caps requests at 100 pages regardless of --max-items", async () => {
    let calls = 0;
    const endless = {
      call: async () => {
        calls++;
        return {
          status: 200,
          headers: {},
          body: { data: [calls], meta: { cursor: `next-${calls}` } },
          ok: true,
        } as const;
      },
    };
    const result = await callAllPages(
      endless,
      listOperation("cursor"),
      { path: {}, query: {}, headers: {}, cookies: {} },
      100_000,
    );
    expect(calls).toBe(100);
    expect((result.body as any).meta).toMatchObject({
      pages: 100,
      fetchedItems: 100,
      truncated: true,
    });
  });

  test("returns a failing page unchanged", async () => {
    const failing = {
      call: async () =>
        ({ status: 500, headers: {}, body: { message: "boom" }, ok: false }) as const,
    };
    const result = await callAllPages(
      failing,
      listOperation("page"),
      { path: {}, query: {}, headers: {}, cookies: {} },
    );
    expect(result.status).toBe(500);
    expect(result.ok).toBe(false);
  });
});

describe("exit code taxonomy", () => {
  const getOperation: ApiOperation = {
    key: "GET /api/public/v2/prompts/{promptName}",
    operationId: "prompts_get",
    method: "GET",
    path: "/api/public/v2/prompts/{promptName}",
    auth: { required: false, schemes: [] },
    command: { resource: "prompts", action: "get" },
    pathParameterOrder: ["promptName"],
    parameters: [
      {
        location: "path",
        name: "promptName",
        cliName: "prompt-name",
        required: true,
        style: "simple",
        explode: false,
        kind: "string",
      },
    ],
  };

  test("missing credentials fail with the configuration exit code", () => {
    const operation: ApiOperation = {
      ...getOperation,
      auth: { required: true, schemes: ["BasicAuth"] },
    };
    try {
      prepareRequest(
        { host: "https://example.com", timeoutMs: 1000 },
        operation,
        { path: { promptName: "x" }, query: {}, headers: {}, cookies: {} },
      );
      throw new Error("expected a configuration error");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(3);
      expect((error as CliError).message).toContain("Create a key pair under Project settings, API Keys");
    }
  });

  test("removed commands name the next step with the usage exit code", async () => {
    const originalExitCode = process.exitCode;
    try {
      for (const command of ["login", "auth"]) {
        process.exitCode = 0;
        const { stderr } = await captureOutput(() => run(["node", "langfuse", command]));
        expect(stderr).toContain(`Unknown command: ${command}. The CLI has no login step`);
        expect(process.exitCode).toBe(2);
      }
      expect(() => operationByCommand(skillsContract, "traces", "list")).toThrow(
        "Unknown action traces list. Langfuse Cloud removed it on 2026-11-16. Use: api observations list",
      );
    } finally {
      process.exitCode = originalExitCode ?? 0;
    }
  });

  test("network failures carry exit code 4 and name the request", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("connection refused");
    }) as typeof fetch;
    try {
      await createApiClient({ host: "https://example.com", timeoutMs: 50 }).call(
        getOperation,
        { path: { promptName: "x" }, query: {}, headers: {}, cookies: {} },
      );
      throw new Error("expected a network error");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(4);
      expect((error as CliError).message).toContain(
        "GET https://example.com/api/public/v2/prompts/x",
      );
      expect((error as CliError).message).toContain("connection refused");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("unreadable body files carry the local-failure exit code", async () => {
    const operation: ApiOperation = {
      ...getOperation,
      pathParameterOrder: [],
      parameters: [],
      requestBody: {
        required: true,
        contentType: "application/json",
        fieldFlags: false,
        fields: [],
      },
    };
    try {
      await parseOperationInput(operation, [
        "--body-file",
        "/nonexistent/cli-test-body.json",
      ]);
      throw new Error("expected a local file error");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(6);
    }
  });

  test("HTTP failures set exit code 5", async () => {
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await captureOutput(() =>
        writeResult(
          { status: 404, headers: {}, body: { message: "nope" }, ok: false },
          {
            host: "https://example.com",
            timeoutMs: 1000,
            json: true,
            curl: false,
            showSecrets: false,
          },
        ),
      );
      expect(process.exitCode).toBe(5);
    } finally {
      process.exitCode = originalExitCode ?? 0;
    }
  });
});

describe("result output", () => {
  test("writes an empty file for an empty response body", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-cli-test-"));
    const output = join(directory, "response.json");
    try {
      await writeResult(
        { status: 204, headers: {}, body: null, ok: true },
        {
          host: "http://localhost",
          timeoutMs: 1_000,
          json: false,
          curl: false,
          showSecrets: false,
          output,
        },
      );

      expect(await Bun.file(output).text()).toBe("");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
