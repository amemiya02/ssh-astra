import { describe, expect, it } from "vitest";
import { dangersToConfirm, findDangerousCommands } from "./dangerous-commands";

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
    ["shred -u secrets.txt", "shred"],
    ["crontab -r", "crontab -r"],
    ["git clean -fdx", "git clean -fdx"],
    ["zpool destroy tank", "zpool destroy"],
    ["sudo zfs destroy -r tank/data", "zfs destroy"],
    ["lvremove -f vg0/data", "lvremove"],
    ["diskutil eraseDisk APFS Blank disk2", "diskutil eraseDisk"],
    ["Format-Volume -DriveLetter D", "Format-Volume"],
    ["Clear-Disk -Number 1 -RemoveData", "Clear-Disk"],
    ["Stop-Computer -Force", "Stop-Computer"],
    ["Restart-Computer", "Restart-Computer"],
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
    "crontab -l",
    "git clean -n",
    "zpool status tank",
    "diskutil list",
    "Get-Volume",
    "lvs",
  ])("leaves %s alone", (command) => {
    expect(hit(command)).toEqual([]);
  });

  it.each([
    ["/bin/rm -rf /", "/bin/rm -rf"],
    ["/usr/bin/rm -rf ${dir}", "/usr/bin/rm -rf"],
    ["\\rm -rf /", "\\rm -rf"],
    ["./rm -rf build", "./rm -rf"],
    ["sudo /sbin/reboot", "/sbin/reboot"],
    ["/usr/bin/sudo rm -rf /opt", "rm -rf"],
    ["sudo -u root /usr/sbin/shutdown -h now", "/usr/sbin/shutdown"],
    ["env /bin/rm -rf /", "/bin/rm -rf"],
    ["env LANG=C rm -rf /", "rm -rf"],
    ["FORCE=1 rm -rf /", "rm -rf"],
    ["command /bin/rm -rf x", "/bin/rm -rf"],
    ["exec /sbin/poweroff", "/sbin/poweroff"],
    ["/usr/bin/env rm -rf x", "rm -rf"],
    ["find / -exec /bin/rm {} +", "-exec /bin/rm"],
    ["/usr/bin/find . -delete", "-delete"],
    ["/bin/dd if=/dev/zero of=/dev/sdb", "of=/dev/sdb"],
    ["/sbin/mkfs.ext4 /dev/sdb1", "/sbin/mkfs.ext4"],
    ["/sbin/wipefs -a /dev/sdb", "/sbin/wipefs"],
    ["/usr/sbin/shred -u key", "/usr/sbin/shred"],
    ["/sbin/halt", "/sbin/halt"],
    ["bash -c 'rm -rf /'", "rm -rf"],
    ["sh -c \"reboot\"", "reboot"],
    ["sudo zsh -c 'cd / && /bin/rm -rf tmp'", "/bin/rm -rf"],
    ["/bin/dash -ec 'shutdown now'", "shutdown"],
  ])("finds the spelling %s", (command, part) => {
    expect(hit(command)).toEqual([part]);
  });

  it.each([
    "bash -c 'echo rm -rf /'",
    "sh -c 'ls -la'",
    "echo bash -c 'rm -rf /'",
    "/opt/rmtool -rf x",
    "~/bin/reboot-notes.sh",
  ])("leaves the spelling %s alone", (command) => {
    expect(hit(command)).toEqual([]);
  });

  it("gives the column inside a shell's -c text", () => {
    expect(findDangerousCommands("bash -c 'rm -rf /'")).toEqual([{ line: 1, column: 10, text: "rm -rf" }]);
  });

  it("gives the line and column of every match", () => {
    expect(findDangerousCommands("ls\ncd / && rm -rf tmp\n\nreboot")).toEqual([
      { line: 2, column: 9, text: "rm -rf" },
      { line: 4, column: 1, text: "reboot" },
    ]);
  });
});

describe("dangersToConfirm", () => {
  it("asks about every match while the question is on", () => {
    expect(dangersToConfirm("rm -rf build", { recipients: 1, confirm: true }).map(({ text }) => text)).toEqual(["rm -rf"]);
    expect(dangersToConfirm("ls", { recipients: 3, confirm: true })).toEqual([]);
  });

  it("skips the question for one Terminal once it is turned off, never for several", () => {
    expect(dangersToConfirm("reboot", { recipients: 1, confirm: false })).toEqual([]);
    expect(dangersToConfirm("reboot", { recipients: 2, confirm: false }).map(({ text }) => text)).toEqual(["reboot"]);
  });
});
