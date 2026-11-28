import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// A fingerprint of the app's code: what the browser keeps of its own making (painted maps) is made
// again by a new build, never shown from an old one
const build = (() => {
  const src = fileURLToPath(new URL("./src", import.meta.url));
  const h = createHash("sha1");
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else { h.update(relative(src, p).replace(/\\/g, "/")); h.update(readFileSync(p)); }
    }
  };
  walk(src);
  return h.digest("hex").slice(0, 12);
})();

export default defineConfig({
  plugins: [react()],
  define: { __APP_BUILD__: JSON.stringify(build) },
  base: "./",
  // (the GlideLine Studio server, when one runs beside the dev server: see server/)
  server: { proxy: { "/api": process.env.HYZERLAB_API ?? "http://127.0.0.1:8787" } },
});
