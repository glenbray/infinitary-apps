import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The libraries a binary loads, and its run paths, as `otool -l` prints them. */
function loadCommands(listing: string) {
  const libraries = new Set<string>();
  const runPaths = new Set<string>();
  let command = "";
  for (const line of listing.split("\n")) {
    command = /^\s*cmd (\S+)/.exec(line)?.[1] ?? command;
    const value = /^\s*(?:name|path) (.+) \(offset \d+\)$/.exec(line)?.[1];
    if (!value) continue;
    // Weak loads count too: one the app ships and cannot reach lets it start, then fail at first use, and
    // which of the two an Xcode version links is its own choice.
    if (/^LC_(LOAD|LOAD_WEAK|REEXPORT)_DYLIB$/.test(command)) libraries.add(value);
    if (command === "LC_RPATH") runPaths.add(value);
  }
  return { libraries: [...libraries], runPaths: [...runPaths] };
}

/**
 * Each library the app or an extension expects inside the app bundle and cannot find there.
 * On an iOS version that does not carry a missing one, a strong load ends the launch and a weak one fails
 * at first use. A simulator of a newer iOS cannot show either: iOS 26 has Span built in, while iOS 18
 * needs the app's own copy.
 */
export function missingLibraries(app: string, listing: (binary: string) => string): string[] {
  const plugIns = join(app, "PlugIns");
  const parts = [app, ...readdirSync(plugIns).filter((entry) => entry.endsWith(".appex"))
    .map((entry) => join(plugIns, entry))];
  return parts.flatMap((part) => {
    const name = basename(part).replace(/\.\w+$/, "");
    const { libraries, runPaths } = loadCommands(listing(join(part, name)));
    // For an app and an extension alike, both tokens name the folder of the binary being started.
    const expand = (path: string) => path.replace(/^@(?:executable|loader)_path/, part);
    return libraries
      .filter((library) => library.startsWith("@"))
      .filter((library) => {
        const places = library.startsWith("@rpath/")
          ? runPaths.filter((path) => path.startsWith("@"))
              .map((path) => join(expand(path), library.slice("@rpath/".length)))
          : [expand(library)];
        return !places.some((place) => existsSync(resolve(place)));
      })
      .map((library) => `${name} cannot load ${library}: no run path of it holds that file in the app.`);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const app = process.argv[2];
  if (!app) throw new Error("Give the built Infinitary.app to check.");
  const problems = missingLibraries(resolve(app), (binary) =>
    execFileSync("xcrun", ["otool", "-l", binary], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log("The app and its extensions find every library they carry.");
}
