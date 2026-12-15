import { cpSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const source = new URL("node_modules/pdfjs-dist/", root);
const target = new URL("public/pdfjs/", root);
mkdirSync(target, { recursive: true });
for (const directory of ["wasm", "cmaps", "standard_fonts", "iccs"]) {
  cpSync(fileURLToPath(new URL(directory, source)), fileURLToPath(new URL(directory, target)), { recursive: true });
}
