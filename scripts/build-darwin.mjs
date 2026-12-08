import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform === "darwin") {
  execFileSync("/usr/bin/clang", [
    "-std=c11", "-D_DARWIN_C_SOURCE", "-O2", "-Wall", "-Wextra", "-Werror",
    "src/processes-darwin.c", "-o", "dist/processes-darwin",
  ], { cwd: fileURLToPath(new URL("../", import.meta.url)), stdio: "inherit" });
}
