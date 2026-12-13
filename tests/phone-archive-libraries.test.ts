import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { missingLibraries } from "../scripts/phone-archive-libraries";
import { scratchDir } from "./helpers/scratchDirs";

// Issue 1308: the App Store app and its widget closed at launch on iOS 18 because they could not load
// libswiftCompatibilitySpan.dylib, which the app carried in its Frameworks folder.
// The readings are `otool -l` on this project's builds before and after the run paths were added.
const reading = (build: "main" | "fixed") => (binary: string) =>
  readFileSync(`tests/fixtures/phone-otool/${build}/${binary.split("/").pop()}.txt`, "utf8");

function builtApp(files: string[]) {
  const app = join(scratchDir("infinitary-phone-libraries-"), "Infinitary.app");
  for (const file of files) {
    mkdirSync(dirname(join(app, file)), { recursive: true });
    writeFileSync(join(app, file), "");
  }
  return app;
}

const span = "Frameworks/libswiftCompatibilitySpan.dylib";
const cannot = (part: string) =>
  `${part} cannot load @rpath/libswiftCompatibilitySpan.dylib: no run path of it holds that file in the app.`;

describe("the built phone app's own libraries", () => {
  it("names the app and the widget that cannot reach the Span library they carry", () => {
    expect(missingLibraries(builtApp([span]), reading("main"))).toEqual([
      cannot("Infinitary"),
      cannot("InfinitaryWidget"),
    ]);
  });

  it("finds it from the app and, two folders up, from the widget once both have run paths", () => {
    expect(missingLibraries(builtApp([span]), reading("fixed"))).toEqual([]);
  });

  it("names them when the archive left the library out", () => {
    expect(missingLibraries(builtApp([]), reading("fixed"))).toEqual([
      cannot("Infinitary"),
      cannot("InfinitaryWidget"),
    ]);
  });
});
