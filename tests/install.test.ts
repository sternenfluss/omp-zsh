import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const INSTALL_SH = join(REPO_ROOT, "install.sh");
const UNINSTALL_SH = join(REPO_ROOT, "uninstall.sh");
const BIN_OMP_ZSH = join(REPO_ROOT, "bin", "omp-zsh");
const BIN_STARSHIP = join(REPO_ROOT, "bin", "omp-starship-model");

function runCmd(cmd: string, args: string[], env: Record<string, string | undefined>, cwd?: string) {
  const res = spawnSync(cmd, args, {
    cwd,
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
  return res;
}

function setupRemoteFixture(baseDir: string): { remoteDir: string; seedDir: string } {
  const remoteDir = join(baseDir, "remote.git");
  const seedDir = join(baseDir, "seed");
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };

  expect(runCmd("git", ["init", "--bare", "-b", "master", remoteDir], gitEnv).status).toBe(0);
  expect(runCmd("git", ["init", "-b", "master", seedDir], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "remote", "add", "origin", remoteDir], gitEnv).status).toBe(0);

  // Populate minimal realistic omp-zsh layout using the real install.sh, uninstall.sh, and bin/omp-zsh
  mkdirSync(join(seedDir, "bin"), { recursive: true });
  mkdirSync(join(seedDir, "src", "daemon"), { recursive: true });
  mkdirSync(join(seedDir, "src", "hud"), { recursive: true });

  const copyFiles: Array<[string, string]> = [
    [INSTALL_SH, join(seedDir, "install.sh")],
    [UNINSTALL_SH, join(seedDir, "uninstall.sh")],
    [BIN_OMP_ZSH, join(seedDir, "bin", "omp-zsh")],
    [BIN_STARSHIP, join(seedDir, "bin", "omp-starship-model")],
  ];
  for (const [src, dst] of copyFiles) {
    writeFileSync(dst, readFileSync(src));
  }
  for (const stub of [
    "omp-zsh.plugin.zsh",
    "src/runner.ts",
    "src/rpc-cmd.ts",
    "src/cli.ts",
    "src/suggest.ts",
    "src/local-cmd.ts",
    "src/omp-pickers.ts",
    "src/daemon/server.ts",
    "src/daemon/client.ts",
    "src/hud/hud.ts",
  ]) {
    writeFileSync(join(seedDir, stub), "#!/bin/sh\n# mainline\n");
  }
  writeFileSync(join(seedDir, "package.json"), JSON.stringify({ name: "omp-zsh", version: "1.0.2" }) + "\n");

  expect(runCmd("git", ["-C", seedDir, "add", "."], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "commit", "-m", "v1.0.2"], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "tag", "-a", "v1.0.2", "-m", "v1.0.2"], gitEnv).status).toBe(0);

  // Advance master to v1.0.3
  writeFileSync(join(seedDir, "package.json"), JSON.stringify({ name: "omp-zsh", version: "1.0.3" }) + "\n");
  expect(runCmd("git", ["-C", seedDir, "add", "package.json"], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "commit", "-m", "v1.0.3"], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "tag", "-a", "v1.0.3", "-m", "v1.0.3"], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "push", "-u", "origin", "master", "--tags"], gitEnv).status).toBe(0);

  // Create v2-next branch with distinct marker
  expect(runCmd("git", ["-C", seedDir, "checkout", "-b", "v2-next"], gitEnv).status).toBe(0);
  writeFileSync(join(seedDir, "omp-zsh.plugin.zsh"), "#!/bin/sh\n# next-m1\n");
  expect(runCmd("git", ["-C", seedDir, "add", "omp-zsh.plugin.zsh"], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "commit", "-m", "feat: next m1"], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "tag", "-a", "v2.0.0-next.0", "-m", "Next prerelease"], gitEnv).status).toBe(0);
  expect(runCmd("git", ["-C", seedDir, "push", "-u", "origin", "v2-next", "--tags"], gitEnv).status).toBe(0);

  return { remoteDir, seedDir };
}

describe("install.sh, bin/omp-zsh & uninstall.sh: next channel and side-by-side installs", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  test("--next --side-by-side installs alongside mainline without touching mainline files, .zshrc, or starship.toml, and updates/uninstalls cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-install-test-"));
    dirs.push(dir);
    const { remoteDir, seedDir } = setupRemoteFixture(dir);

    const fakeHome = join(dir, "home");
    const xdgData = join(fakeHome, ".local", "share");
    const binDir = join(fakeHome, ".local", "bin");
    const zshrc = join(fakeHome, ".zshrc");
    const starshipCfg = join(fakeHome, ".config", "starship.toml");
    mkdirSync(join(fakeHome, ".config"), { recursive: true });
    writeFileSync(zshrc, "# user zshrc\n");
    writeFileSync(starshipCfg, "add_newline = false\n");

    const env = {
      ...process.env,
      HOME: fakeHome,
      ZDOTDIR: fakeHome,
      XDG_DATA_HOME: xdgData,
      STARSHIP_CONFIG: starshipCfg,
      OMP_ZSH_BIN_DIR: binDir,
      OMP_ZSH_REPO: remoteDir,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    // 1. Install mainline master first (via stdin so LOCAL_CHECKOUT is empty, simulating curl | sh)
    const installMain = spawnSync("sh", ["-s", "--", "--repo", remoteDir], {
      input: readFileSync(INSTALL_SH, "utf8"),
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(installMain.status).toBe(0);
    const mainDir = join(xdgData, "omp-zsh");
    expect(existsSync(join(mainDir, "omp-zsh.plugin.zsh"))).toBe(true);
    expect(readFileSync(join(mainDir, "omp-zsh.plugin.zsh"), "utf8")).toContain("# mainline");
    expect(readlinkSync(join(binDir, "omp-zsh"))).toBe(join(mainDir, "bin", "omp-zsh"));
    expect(readlinkSync(join(binDir, "omp-starship-model"))).toBe(join(mainDir, "bin", "omp-starship-model"));

    const zshrcBefore = readFileSync(zshrc, "utf8");
    const starshipBefore = readFileSync(starshipCfg, "utf8");
    expect(zshrcBefore).toContain("omp-zsh.plugin.zsh");
    expect(starshipBefore).toContain("[custom.omp]");

    // 2. Install v2-next side-by-side
    const installNext = spawnSync("sh", ["-s", "--", "--next", "--side-by-side", "--repo", remoteDir], {
      input: readFileSync(INSTALL_SH, "utf8"),
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(installNext.status).toBe(0);
    expect(installNext.stdout).toContain('eval "$(omp-zsh-next init)"');

    const nextDir = join(xdgData, "omp-zsh-next");
    expect(existsSync(join(nextDir, "omp-zsh.plugin.zsh"))).toBe(true);
    expect(readFileSync(join(nextDir, "omp-zsh.plugin.zsh"), "utf8")).toContain("# next-m1");
    expect(runCmd("git", ["-C", nextDir, "symbolic-ref", "--short", "HEAD"], env).stdout.trim()).toBe("v2-next");

    // Verify mainline files, symlinks, .zshrc, and starship.toml are 100% untouched
    expect(readFileSync(join(mainDir, "omp-zsh.plugin.zsh"), "utf8")).toContain("# mainline");
    expect(readlinkSync(join(binDir, "omp-zsh"))).toBe(join(mainDir, "bin", "omp-zsh"));
    expect(readlinkSync(join(binDir, "omp-starship-model"))).toBe(join(mainDir, "bin", "omp-starship-model"));
    expect(readlinkSync(join(binDir, "omp-zsh-next"))).toBe(join(nextDir, "bin", "omp-zsh"));
    expect(readFileSync(zshrc, "utf8")).toBe(zshrcBefore);
    expect(readFileSync(starshipCfg, "utf8")).toBe(starshipBefore);

    // Verify --version reports semver on mainline and next(<sha>) on v2-next
    const mainVer = runCmd(join(binDir, "omp-zsh"), ["--version"], env);
    expect(mainVer.status).toBe(0);
    expect(mainVer.stdout.trim()).toBe("1.0.3");
    const nextSha = runCmd("git", ["-C", nextDir, "rev-parse", "--short", "HEAD"], env).stdout.trim();
    const nextVer = runCmd(join(binDir, "omp-zsh-next"), ["--version"], env);
    expect(nextVer.status).toBe(0);
    expect(nextVer.stdout.trim()).toBe(`next(${nextSha})`);

    // 3. `omp-zsh-next init` prepends next/bin ahead of PATH so Starship picks next's omp-starship-model
    const initOut = runCmd(join(binDir, "omp-zsh-next"), ["init"], env);
    expect(initOut.status).toBe(0);
    expect(initOut.stdout).toContain(`path=('${join(nextDir, "bin")}'`);
    expect(initOut.stdout).toContain(`source '${join(nextDir, "omp-zsh.plugin.zsh")}'`);

    // 4. Push a new commit to v2-next and run `omp-zsh-next update` -> updates next only
    writeFileSync(join(seedDir, "omp-zsh.plugin.zsh"), "#!/bin/sh\n# next-m1-rev2\n");
    expect(runCmd("git", ["-C", seedDir, "add", "omp-zsh.plugin.zsh"], env).status).toBe(0);
    expect(runCmd("git", ["-C", seedDir, "commit", "-m", "fix: next rev2"], env).status).toBe(0);
    expect(runCmd("git", ["-C", seedDir, "push", "origin", "v2-next"], env).status).toBe(0);

    const updNext = runCmd(join(binDir, "omp-zsh-next"), ["update"], env);
    expect(updNext.status).toBe(0);
    expect(readFileSync(join(nextDir, "omp-zsh.plugin.zsh"), "utf8")).toContain("# next-m1-rev2");
    expect(readFileSync(join(mainDir, "omp-zsh.plugin.zsh"), "utf8")).toContain("# mainline");

    // 5. `omp-zsh-next uninstall` removes ONLY nextDir and omp-zsh-next symlink
    const uninstNext = runCmd(join(binDir, "omp-zsh-next"), ["uninstall"], env);
    expect(uninstNext.status).toBe(0);
    expect(existsSync(nextDir)).toBe(false);
    expect(() => lstatSync(join(binDir, "omp-zsh-next"))).toThrow();
    // Mainline remains completely intact!
    expect(existsSync(mainDir)).toBe(true);
    expect(readlinkSync(join(binDir, "omp-zsh"))).toBe(join(mainDir, "bin", "omp-zsh"));
    expect(readFileSync(zshrc, "utf8")).toBe(zshrcBefore);
    expect(readFileSync(starshipCfg, "utf8")).toBe(starshipBefore);
  });

  test("latest installs a stable tag, while an explicit prerelease remains installable", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-prerelease-"));
    dirs.push(dir);
    const { remoteDir } = setupRemoteFixture(dir);
    for (const [version, marker] of [["latest", "# mainline"], ["2.0.0-next.0", "# next-m1"]] as const) {
      const home = join(dir, version);
      const result = spawnSync("sh", ["-s", "--", "--repo", remoteDir, "--version", version, "--no-zshrc", "--no-starship"], {
        input: readFileSync(INSTALL_SH),
        env: { ...process.env, HOME: home, XDG_DATA_HOME: home, OMP_ZSH_BIN_DIR: join(home, "bin") },
      });
      expect(result.status).toBe(0);
      expect(readFileSync(join(home, "omp-zsh", "omp-zsh.plugin.zsh"), "utf8")).toContain(marker);
    }
  });

  test("in-place omp-zsh update supports --next, --version latest, and --stable channel switches", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-update-test-"));
    dirs.push(dir);
    const { remoteDir } = setupRemoteFixture(dir);

    const fakeHome = join(dir, "home");
    const xdgData = join(fakeHome, ".local", "share");
    const binDir = join(fakeHome, ".local", "bin");
    mkdirSync(fakeHome, { recursive: true });

    const env = {
      ...process.env,
      HOME: fakeHome,
      ZDOTDIR: fakeHome,
      XDG_DATA_HOME: xdgData,
      OMP_ZSH_BIN_DIR: binDir,
      OMP_ZSH_REPO: remoteDir,
    };

    const installMain = spawnSync("sh", ["-s", "--", "--repo", remoteDir, "--no-zshrc", "--no-starship"], {
      input: readFileSync(INSTALL_SH, "utf8"),
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(installMain.status).toBe(0);
    const mainDir = join(xdgData, "omp-zsh");
    const cli = join(binDir, "omp-zsh");

    // Switch mainline -> v2-next tracking branch
    const toNext = runCmd(cli, ["update", "--next"], env);
    expect(toNext.status).toBe(0);
    expect(runCmd("git", ["-C", mainDir, "symbolic-ref", "--short", "HEAD"], env).stdout.trim()).toBe("v2-next");
    expect(readFileSync(join(mainDir, "omp-zsh.plugin.zsh"), "utf8")).toContain("# next-m1");
    const switchedNextSha = runCmd("git", ["-C", mainDir, "rev-parse", "--short", "HEAD"], env).stdout.trim();
    expect(runCmd(cli, ["--version"], env).stdout.trim()).toBe(`next(${switchedNextSha})`);

    // Switch -> --version latest (resolves highest semver tag v1.0.3)
    const toLatest = runCmd(cli, ["update", "--version", "latest"], env);
    expect(toLatest.status).toBe(0);
    expect(readFileSync(join(mainDir, "package.json"), "utf8")).toContain('"1.0.3"');
    expect(readFileSync(join(mainDir, "omp-zsh.plugin.zsh"), "utf8")).toContain("# mainline");
    expect(runCmd(cli, ["--version"], env).stdout.trim()).toBe("1.0.3");

    // Switch -> --stable (back onto master tracking branch)
    const toStable = runCmd(cli, ["update", "--stable"], env);
    expect(toStable.status).toBe(0);
    expect(runCmd("git", ["-C", mainDir, "symbolic-ref", "--short", "HEAD"], env).stdout.trim()).toBe("master");
    expect(runCmd(cli, ["--version"], env).stdout.trim()).toBe("1.0.3");
  });

  test("omp-zsh update --next advances HEAD on shallow clone when remote v2-next moves ahead by multiple commits", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-update-next-shallow-"));
    dirs.push(dir);
    const { remoteDir, seedDir } = setupRemoteFixture(dir);

    const fakeHome = join(dir, "home");
    const xdgData = join(fakeHome, ".local", "share");
    const binDir = join(fakeHome, ".local", "bin");
    mkdirSync(fakeHome, { recursive: true });

    const env = {
      ...process.env,
      HOME: fakeHome,
      ZDOTDIR: fakeHome,
      XDG_DATA_HOME: xdgData,
      OMP_ZSH_BIN_DIR: binDir,
      OMP_ZSH_REPO: remoteDir,
    };

    // Fresh shallow install on v2-next
    const installNext = spawnSync("sh", ["-s", "--", "--next", "--repo", remoteDir, "--no-zshrc", "--no-starship"], {
      input: readFileSync(INSTALL_SH, "utf8"),
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(installNext.status).toBe(0);
    const installDir = join(xdgData, "omp-zsh");
    const cli = join(binDir, "omp-zsh");
    const oldSha = runCmd("git", ["-C", installDir, "rev-parse", "--short", "HEAD"], env).stdout.trim();
    expect(runCmd(cli, ["--version"], env).stdout.trim()).toBe(`next(${oldSha})`);

    // Push 2 new commits to v2-next so a --depth 1 fetch has no shared ancestor with oldSha
    const gitEnv = {
      ...env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    expect(runCmd("git", ["-C", seedDir, "checkout", "v2-next"], gitEnv).status).toBe(0);
    writeFileSync(join(seedDir, "omp-zsh.plugin.zsh"), "# next-m1\n# commit-1\n", "utf8");
    expect(runCmd("git", ["-C", seedDir, "add", "."], gitEnv).status).toBe(0);
    expect(runCmd("git", ["-C", seedDir, "commit", "-m", "chore: next commit 1"], gitEnv).status).toBe(0);
    writeFileSync(join(seedDir, "omp-zsh.plugin.zsh"), "# next-m1\n# commit-2\n", "utf8");
    expect(runCmd("git", ["-C", seedDir, "add", "."], gitEnv).status).toBe(0);
    expect(runCmd("git", ["-C", seedDir, "commit", "-m", "chore: next commit 2"], gitEnv).status).toBe(0);
    expect(runCmd("git", ["-C", seedDir, "push", "origin", "v2-next"], gitEnv).status).toBe(0);
    const expectedNewSha = runCmd("git", ["-C", seedDir, "rev-parse", "--short", "HEAD"], gitEnv).stdout.trim();
    expect(expectedNewSha).not.toBe(oldSha);

    // Run `omp-zsh update --next`
    const upd = runCmd(cli, ["update", "--next"], env);
    expect(upd.status).toBe(0);
    expect(upd.stdout).toContain(`Updated omp-zsh: next(${oldSha}) (${oldSha}) -> next(${expectedNewSha}) (${expectedNewSha})`);
    expect(runCmd("git", ["-C", installDir, "rev-parse", "--short", "HEAD"], env).stdout.trim()).toBe(expectedNewSha);
    expect(runCmd("git", ["-C", installDir, "symbolic-ref", "--short", "HEAD"], env).stdout.trim()).toBe("v2-next");
    expect(runCmd(cli, ["--version"], env).stdout.trim()).toBe(`next(${expectedNewSha})`);
    expect(readFileSync(join(installDir, "omp-zsh.plugin.zsh"), "utf8")).toContain("# commit-2");
  });
});
