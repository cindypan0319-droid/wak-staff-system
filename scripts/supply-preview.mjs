import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(import.meta.url);

const workbook = process.argv[2];
if (!workbook) {
  console.error("Usage: npm run supply:preview -- <workbook.xlsx>");
  process.exit(1);
}
const port = process.env.WAK_SUPPLY_DEMO_PORT || "3010";
const child = spawn(process.execPath, [require.resolve("next/dist/bin/next"), "dev", "--webpack", "-H", "127.0.0.1", "-p", port], {
  cwd: path.resolve(import.meta.dirname, ".."),
  env: {
    ...process.env,
    WAK_SUPPLY_DEMO: "1",
    WAK_SUPPLY_WORKBOOK: path.resolve(workbook),
    NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:1",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "local-preview-placeholder",
    SUPABASE_SERVICE_ROLE_KEY: "local-preview-placeholder",
  },
  stdio: "inherit",
});
child.on("exit", (code) => { process.exitCode = code ?? 0; });
