import { describe, expect, it } from "vitest";
import { commandFix } from "./command-fixes";

describe("commandFix", () => {
  it("sets the upstream branch git asks for when a push has none", () => {
    expect(commandFix({
      commandLine: "git push",
      exitCode: 128,
      output: [
        "fatal: The current branch feature/login has no upstream branch.",
        "To push the current branch and set the remote as upstream, use",
        "",
        "    git push --set-upstream origin feature/login",
        "",
      ].join("\n"),
    })).toEqual({ rule: "gitSetUpstream", kind: "command", text: "git push --set-upstream origin feature/login" });
  });

  it("leaves a push that succeeded, or another command printing the same hint, alone", () => {
    const output = "    git push --set-upstream origin main";
    expect(commandFix({ commandLine: "git push", exitCode: 0, output })).toBeUndefined();
    expect(commandFix({ commandLine: "cat notes.txt", exitCode: 1, output })).toBeUndefined();
  });

  it("does not copy shell syntax from output into the command line", () => {
    expect(commandFix({
      commandLine: "git push",
      exitCode: 128,
      output: "    git push --set-upstream origin $(rm -rf ~)",
    })).toBeUndefined();
    expect(commandFix({ commandLine: "git push", exitCode: 128, output: "    git push --set-upstream origin main;reboot" }))
      .toBeUndefined();
  });

  it.each([
    ["GitHub", [
      "remote: ",
      "remote: Create a pull request for 'login' on GitHub by visiting:",
      "remote:      https://github.com/acme/app/pull/new/login",
      "remote: ",
      "To github.com:acme/app.git",
      " * [new branch]      login -> login",
    ], "https://github.com/acme/app/pull/new/login"],
    ["GitLab", [
      "remote: ",
      "remote: To create a merge request for login, visit:",
      "remote:   https://gitlab.example.com/acme/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=login",
      "remote: ",
    ], "https://gitlab.example.com/acme/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=login"],
    ["Bitbucket", [
      "remote: Create pull request for login:",
      "remote:   https://bitbucket.org/acme/app/pull-requests/new?source=login&t=1",
    ], "https://bitbucket.org/acme/app/pull-requests/new?source=login&t=1"],
  ])("offers the new %s merge request link a push printed", (_host, lines, url) => {
    expect(commandFix({ commandLine: "git push -u origin login", exitCode: 0, output: lines.join("\n") }))
      .toEqual({ rule: "openMergeRequest", kind: "link", text: url });
  });

  it("opens only web links", () => {
    expect(commandFix({
      commandLine: "git push",
      exitCode: 0,
      output: "remote: Create a pull request for 'x' on GitHub by visiting:\nremote:   file:///etc/passwd",
    })).toBeUndefined();
  });

  it.each([
    ["git's most similar command", "git stauts -s", 1,
      "git: 'stauts' is not a git command. See 'git --help'.\n\nThe most similar command is\n\tstatus", "git status -s"],
    ["the first of git's similar commands", "git -C app comit -m wip", 1,
      "git: 'comit' is not a git command. See 'git --help'.\n\nThe most similar commands are\n\tcommit\n\tclone", "git -C app commit -m wip"],
    ["git's two-dash option", "git commit -amend", 129,
      "error: did you mean `--amend` (with two dashes)?", "git commit --amend"],
    ["cargo's similar command", "cargo biuld --release", 101,
      "error: no such command: `biuld`\n\n\tDid you mean `build`?\n\n\tView all installed commands with `cargo --list`", "cargo build --release"],
    ["cargo's newer hint", "cargo tset", 101,
      "error: no such command: `tset`\n\nhelp: a command with a similar name exists: `test`", "cargo test"],
    ["npm's similar command", "npm instal lodash", 1,
      'Unknown command: "instal"\n\nDid you mean this?\n    npm install # Install a package\nTo see a list of supported npm commands, run:\n  npm help', "npm install lodash"],
    ["the shell's command-not-found hint", "pyhton3 -V", 127,
      "Command 'pyhton3' not found, did you mean:\n  command 'python3' from deb python3 (3.12.3-0ubuntu2)\nTry: sudo apt install <deb name>", "python3 -V"],
    ["a known command one edit away", "gti status", 127, "bash: gti: command not found", "git status"],
    ["a known command one edit away, in zsh", "  sl -la", 127, "zsh: command not found: sl", "  ls -la"],
  ])("corrects a misspelled command with %s", (_case, commandLine, exitCode, output, text) => {
    expect(commandFix({ commandLine, exitCode, output })).toEqual({ rule: expect.any(String), kind: "command", text });
  });

  it("guesses no command when none or several known ones are one edit away", () => {
    expect(commandFix({ commandLine: "frobnicate", exitCode: 127, output: "bash: frobnicate: command not found" })).toBeUndefined();
    // "cp" and "cd" are both one edit from "cx".
    expect(commandFix({ commandLine: "cx a b", exitCode: 127, output: "bash: cx: command not found" })).toBeUndefined();
  });

  it("corrects only the word the hint is about", () => {
    expect(commandFix({
      commandLine: "git log --grep stauts",
      exitCode: 1,
      output: "git: 'stauts' is not a git command. See 'git --help'.\n\nThe most similar command is\n\tstatus",
    })).toBeUndefined();
  });

  it.each([
    ["Node", "node server.js", 1, "Error: listen EADDRINUSE: address already in use :::3000\n    at Server.setupListenHandle", 3000],
    ["Node on one address", "npm run dev", 1, "Error: listen EADDRINUSE: address already in use 127.0.0.1:8080", 8080],
    ["Go", "go run .", 1, "2024/05/01 listen tcp :8080: bind: address already in use\nexit status 1", 8080],
    ["Ruby", "bin/rails s", 1, 'Address already in use - bind(2) for "127.0.0.1" port 3000 (Errno::EADDRINUSE)', 3000],
    ["nginx", "sudo nginx", 1, "nginx: [emerg] bind() to 0.0.0.0:80 failed (98: Address already in use)", 80],
    ["Vite", "pnpm vite --strictPort", 1, "error when starting dev server:\nError: Port 5173 is already in use", 5173],
  ])("frees the port %s found taken", (_program, commandLine, exitCode, output, port) => {
    expect(commandFix({ commandLine, exitCode, output }))
      .toEqual({ rule: "freePort", kind: "command", text: `kill $(lsof -t -iTCP:${port} -sTCP:LISTEN)` });
  });

  it("frees no port when the command succeeded or the port is out of range", () => {
    const output = "Error: listen EADDRINUSE: address already in use :::3000";
    expect(commandFix({ commandLine: "node server.js", exitCode: 0, output })).toBeUndefined();
    expect(commandFix({ commandLine: "node server.js", exitCode: 1, output: "Error: Port 70000 is already in use" })).toBeUndefined();
  });

  it("looks only at the end of a long output", () => {
    const output = ["Error: Port 3000 is already in use", ...Array.from({ length: 100 }, (_, i) => `line ${i}`)].join("\n");
    expect(commandFix({ commandLine: "node server.js", exitCode: 1, output })).toBeUndefined();
  });
});
