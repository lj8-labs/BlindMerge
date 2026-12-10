// Local-tree reader for discovery: reads a directory from disk into
// the { path, source } shape discoverInTree consumes. Paths are
// returned relative to the root, with forward slashes, sorted — the
// walk order itself is applied again inside discoverInTree (D1).
// Used for local test fixtures and the scan corpus; a GitHub
// connection (src/connect/connect.js) supplies the same shape from
// the API at a recorded SHA. Reading is read-only: nothing here
// writes to the tree it walks.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
export function readLocalTree(rootDir) {
    const files = [];
    const walk = (dir) => {
        const entries = readdirSync(dir, { withFileTypes: true })
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            }
            else if (entry.isFile()) {
                files.push({
                    path: relative(rootDir, full).split("\\").join("/"),
                    source: readFileSync(full, "utf8"),
                });
            }
        }
    };
    if (!statSync(rootDir).isDirectory()) {
        throw new Error(`Not a directory: ${rootDir}`);
    }
    walk(rootDir);
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return files;
}
