import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (["node_modules", ".next", ".git"].includes(entry.name)) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else files.push(full);
  }
  return files;
}

test("production source has no extracted source-site namespaces", async () => {
  const files = await walk(path.join(root, "src"));
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(text, /dashboard-vapi-ai-[0-9a-f]+|assistants-a1f2b3c4|root-8a5edab2|@\/components\/sites\//);
  }
});

test("runtime environment files are excluded from the source tree", async () => {
  for (const name of [".env", ".env.local", ".env.development.local", ".env.test.local", ".env.production.local"]) {
    await assert.rejects(stat(path.join(root, name)));
  }
  assert.equal((await stat(path.join(root, ".env.example"))).isFile(), true);
});

test("package metadata is Acalys-owned", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "@acalys/web");
  assert.equal(pkg.private, true);
  assert.equal(pkg.license, "UNLICENSED");
  assert.match(pkg.description, /Acalys/);
  assert.doesNotMatch(JSON.stringify(pkg), /JCodesMore|website-cloner|website-clone-template/i);
});


test("global hooks directory contains only cross-feature utilities", async () => {
  const hooks = (await readdir(path.join(root, "src/hooks"))).filter((name) => /\.(?:ts|tsx)$/.test(name)).sort();
  assert.deepEqual(hooks, ["use-element-size.ts"]);
});

test("all local TypeScript imports resolve after feature reorganization", async () => {
  const src = path.join(root, "src");
  const files = (await walk(src)).filter((file) => /\.(?:ts|tsx)$/.test(file));
  const importPattern = /(?:from\s+|import\s+)["']([^"']+)["']/g;

  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(importPattern)) {
      const specifier = match[1];
      if (!(specifier.startsWith("@/") || specifier.startsWith("./") || specifier.startsWith("../"))) continue;
      const base = specifier.startsWith("@/")
        ? path.join(src, specifier.slice(2))
        : path.resolve(path.dirname(file), specifier);
      const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")];
      const resolved = await Promise.all(candidates.map(async (candidate) => {
        try { return (await stat(candidate)).isFile(); } catch { return false; }
      }));
      assert.ok(resolved.some(Boolean), `${path.relative(root, file)} imports missing local module ${specifier}`);
    }
  }
});

test("normalized Acalys public asset references exist", async () => {
  const files = (await walk(path.join(root, "src"))).filter((file) => /\.(?:ts|tsx|css)$/.test(file));
  const publicRoot = path.join(root, "public");
  const assetPattern = /["'](\/(?:assets|brand)\/[^"']+)["']/g;

  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(assetPattern)) {
      const target = path.join(publicRoot, match[1].slice(1));
      assert.ok(await stat(target), `${path.relative(root, file)} references missing asset ${match[1]}`);
    }
  }
});

test("dashboard gateway preserves session cookies without exposing runtime callbacks", async () => {
  const gateway = await readFile(path.join(root, "src/app/api/acalys/[...path]/route.ts"), "utf8");
  assert.match(gateway, /"cookie"/);
  assert.match(gateway, /"set-cookie"/);
  assert.match(gateway, /path\[0\] === "runtime"/);
  assert.match(gateway, /CROSS_ORIGIN_MUTATION_REJECTED/);
  assert.match(gateway, /cache-control", "no-store, private"/);
});

test("dashboard API clients do not include the gateway path prefix", async () => {
  // The same-origin gateway builds `${INTERNAL_BASE}/dashboard/v1/${path}`, so a client
  // path that also carries /dashboard/v1 produces a doubled path and a runtime 404.
  // Mocked component tests cannot catch this, so assert it structurally.
  const dir = path.join(root, "src/lib/api");
  const offenders = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".ts")) continue;
    const source = await readFile(path.join(dir, name), "utf8");
    for (const line of source.split("\n")) {
      // Ignore explanatory comments; only flag actual request paths.
      if (line.trimStart().startsWith("//") || line.trimStart().startsWith("*")) continue;
      if (/["'`]\/dashboard\/v1\//.test(line)) offenders.push(`${name}: ${line.trim()}`);
    }
  }
  assert.deepEqual(offenders, [], "API client paths must be relative to the gateway");
});

test("customer PII stays out of the URL", async () => {
  // A customer's phone number in the query string leaks through shared links, browser
  // history and referrers -- sensitive data exposure rather than a convenience trade. Every
  // other Calls filter is on the URL so a reload keeps the view; this one deliberately is
  // not, and that asymmetry is easy to "tidy up" by someone who does not know why.
  const panel = await readFile(
    path.join(root, "src/features/logs/CallsLogsPanel.tsx"),
    "utf8",
  );
  assert.doesNotMatch(panel, /useUrl\w*\(\s*["']customerPhone["']/);
  assert.match(panel, /const \[customerPhone, setCustomerPhone\] = useState\(""\)/);
});

test("URL filter values that reach a server query are allowlisted", async () => {
  // `useUrlList` only rejects unknown entries when told what the known ones are. Without it
  // `?types=invalid` mapped to undefined and `?statuses=invalid` was sent to the API.
  const panel = await readFile(
    path.join(root, "src/features/logs/CallsLogsPanel.tsx"),
    "utf8",
  );
  assert.match(panel, /useUrlList<CallLogType>\("types", CALL_LOG_TYPES\)/);
  assert.match(panel, /useUrlList<ApiCallStatus>\("statuses", CALL_STATUS_IDS\)/);
});
