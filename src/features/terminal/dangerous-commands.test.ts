import { describe, expect, it } from "vitest";
import { findDangerousCommands } from "./dangerous-commands";

const hit = (text: string) => findDangerousCommands(text).map((match) => match.text);

describe("findDangerousCommands", () => {
  it.each([
    ["rm -rf /var/www", "rm -rf"],
    ["rm -r build", "rm -r"],
    ["rm -fr tmp", "rm -fr"],
    ["rm --recursive old", "rm --recursive"],
    ["rm -f *.log", "rm -f"],
    ["sudo rm -Rf /opt/app", "rm -Rf"],
    ["cd /tmp && rm -rf cache", "rm -rf"],
    ["find . -name '*.o' | xargs rm -f", "rm -f"],
    ["find /data -mtime +7 -delete", "-delete"],
    ["find . -exec rm {} \\;", "-exec rm"],
    ["rmdir /s /q C:\\build", "rmdir /s"],
    ["Remove-Item -Recurse -Force .\\dist", "Remove-Item -Recurse"],
    ["mkfs.ext4 /dev/sdb1", "mkfs.ext4"],
    ["sudo mkfs -t xfs /dev/nvme1n1", "mkfs"],
    ["dd if=/dev/zero of=/dev/sda bs=1M", "of=/dev/sda"],
    ["wipefs -a /dev/sdb", "wipefs"],
    ["echo hi > /dev/sda", "> /dev/sda"],
    ["format C: /q", "format C:"],
    ["shutdown -h now", "shutdown"],
    ["sudo reboot", "reboot"],
    ["poweroff", "poweroff"],
    ["halt -p", "halt"],
    ["systemctl poweroff", "systemctl poweroff"],
    ["init 0", "init 0"],
    ["chmod -R 777 /", "chmod -R 777 /"],
    [":(){ :|:& };:", ":(){ :|:& };:"],
    ["DROP DATABASE shop;", "DROP DATABASE"],
    ["drop table users;", "drop table"],
    ["truncate table events;", "truncate table"],
  ])("finds %s", (command, part) => {
    expect(hit(command)).toEqual([part]);
  });

  it.each([
    "rm notes.txt",
    "ls -rf",
    "echo rm -rf /",
    "grep shutdown /var/log/syslog",
    "man reboot",
    "git rm --cached file",
    "curl 'https://example.com/?format=json'",
    "terraform fmt",
    "dd if=disk.img of=backup.img",
    "cat /dev/sda1.txt",
    "./halting-problem",
    "docker rm -f web",
    "kubectl delete pod web-1",
    "select * from drop_tables",
    "initialize 0",
  ])("leaves %s alone", (command) => {
    expect(hit(command)).toEqual([]);
  });

  it("gives the line and column of every match", () => {
    expect(findDangerousCommands("ls\ncd / && rm -rf tmp\n\nreboot")).toEqual([
      { line: 2, column: 9, text: "rm -rf" },
      { line: 4, column: 1, text: "reboot" },
    ]);
  });
});
