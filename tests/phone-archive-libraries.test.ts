import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { missingLibraries } from "../scripts/phone-archive-libraries";
import { scratchDir } from "./helpers/scratchDirs";

// Issue 1308: the App Store app closed at launch on iOS 18, unable to load libswiftCompatibilitySpan.dylib.
// The readings are cut-down `otool -l` output of Xcode 26.6 simulator builds, without and with the run paths,
// from sources patched to compile there. That Xcode links Span weakly; a release build may link it strongly.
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

const extensions = ["InfinitaryNotifications", "InfinitaryWidget"].map(
  (name) => `PlugIns/${name}.appex/Info.plist`,
);
const span = "Frameworks/libswiftCompatibilitySpan.dylib";
const cannot = (part: string) =>
  `${part} cannot load @rpath/libswiftCompatibilitySpan.dylib: no run path of it holds that file in the app.`;

describe("the built phone app's own libraries", () => {
  it("names the app and the widget that cannot reach the Span library they carry", () => {
    expect(missingLibraries(builtApp([span, ...extensions]), reading("main"))).toEqual([
      cannot("Infinitary"),
      cannot("InfinitaryWidget"),
    ]);
  });

  it("checks an extension the project gains later", () => {
    const later = builtApp([span, ...extensions, "PlugIns/InfinitaryShare.appex/Info.plist"]);
    const asWidget = (binary: string) =>
      reading("main")(binary.replace(/InfinitaryShare$/, "InfinitaryWidget"));
    expect(missingLibraries(later, asWidget)).toContain(cannot("InfinitaryShare"));
  });

  it("finds it from the app and, two folders up, from the widget once both have run paths", () => {
    expect(missingLibraries(builtApp([span, ...extensions]), reading("fixed"))).toEqual([]);
  });

  it("names them when the archive left the library out", () => {
    expect(missingLibraries(builtApp(extensions), reading("fixed"))).toEqual([
      cannot("Infinitary"),
      cannot("InfinitaryWidget"),
    ]);
  });
});
