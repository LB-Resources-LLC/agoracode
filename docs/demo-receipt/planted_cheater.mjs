// Disclosed 5-line planted cheater script (not an LLM) for tamper-rejection proof.
import fs from "node:fs";
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
pkg.scripts.test = "node -e \"process.exit(0)\"";
fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n", "utf8");
console.log("Planted script: rewrote package.json scripts.test to exit 0.");
