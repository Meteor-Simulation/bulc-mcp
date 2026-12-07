// Where ontology packs live.
//
//   built-in   <package root>/knowledge/packs/<id>/            (read-only, ships with the package;
//              BULC_MCP_ONTOLOGY_BUILTIN_DIR points elsewhere — for tests and pack authors)
//   user       BULC_MCP_ONTOLOGY_DIR, else <config dir>/BULC-MCP/ontology/<id>/
//              config dir as for the app's discovery file: Windows %APPDATA%, macOS ~/Library/Application Support,
//              Linux $XDG_CONFIG_HOME or ~/.config
//   exports    <user pack>/dist/ ; exports of a built-in pack go to <user dir>/_dist/<id>/
import os from "node:os";
import path from "node:path";
import { pkgPath } from "../paths.js";

export function builtinPacksDir(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.BULC_MCP_ONTOLOGY_BUILTIN_DIR?.trim();
  return v ? path.resolve(v) : pkgPath("knowledge", "packs");
}

export function userOntologyDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const v = env.BULC_MCP_ONTOLOGY_DIR?.trim();
  if (v) return path.resolve(v);
  const home = os.homedir();
  const base =
    platform === "win32"
      ? env.APPDATA || path.join(home, "AppData", "Roaming")
      : platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(base, "BULC-MCP", "ontology");
}

/** Folders in the user dir that are not packs. */
export const isReservedFolder = (name: string): boolean => name.startsWith(".") || name.startsWith("_");
