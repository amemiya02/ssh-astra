import { expect, it } from "vitest";
import { textLinks } from "./text-links";

it("splits a web address out of running text, leaving trailing punctuation as text", () => {
  expect(textLinks("Open https://login.example.com/device?code=AB-12. Then enter the code.")).toEqual([
    { text: "Open " },
    { text: "https://login.example.com/device?code=AB-12", url: "https://login.example.com/device?code=AB-12" },
    { text: ". Then enter the code." },
  ]);
});

it("keeps a closing bracket that belongs to the address and drops one that does not", () => {
  expect(textLinks("(see https://example.com/a_(b))")).toEqual([
    { text: "(see " },
    { text: "https://example.com/a_(b)", url: "https://example.com/a_(b)" },
    { text: ")" },
  ]);
});

it("links only addresses the external link rules allow", () => {
  expect(textLinks("file:///etc/passwd javascript:alert(1) http:/broken mailto:a@b.c")).toEqual([
    { text: "file:///etc/passwd javascript:alert(1) http:/broken mailto:a@b.c" },
  ]);
});

it("finds several addresses on several lines", () => {
  expect(textLinks("a http://x.test\nb https://y.test/z")).toEqual([
    { text: "a " },
    { text: "http://x.test", url: "http://x.test/" },
    { text: "\nb " },
    { text: "https://y.test/z", url: "https://y.test/z" },
  ]);
});

it("returns text without addresses as one part, and nothing for empty text", () => {
  expect(textLinks("Verification code:")).toEqual([{ text: "Verification code:" }]);
  expect(textLinks("")).toEqual([]);
});
