import { register } from "node:module";

const loaderCode = `
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = process.cwd();

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/headers") {
    return {
      shortCircuit: true,
      url: "data:text/javascript,export async function cookies(){return{getAll(){return[]},get(){return undefined},set(){},delete(){}};}",
    };
  }
  if (specifier.startsWith("@/")) {
    const rel = specifier.slice(2);
    const candidates = [
      path.join(rootDir, "src", rel),
      path.join(rootDir, "src", rel + ".ts"),
      path.join(rootDir, "src", rel + ".tsx"),
      path.join(rootDir, "src", rel, "index.ts"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return {
          shortCircuit: true,
          url: pathToFileURL(candidate).href,
        };
      }
    }
  }
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
      throw err;
    }
    const parentPath = context.parentURL ? new URL(context.parentURL).pathname : path.join(rootDir, "index.ts");
    const base = path.resolve(path.dirname(parentPath), specifier);
    for (const ext of [".ts", ".tsx", ".js", ".mjs"]) {
      const withExt = base + ext;
      if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) {
        return {
          shortCircuit: true,
          url: pathToFileURL(withExt).href,
        };
      }
    }
    throw err;
  }
}
`;

register(`data:text/javascript;base64,${Buffer.from(loaderCode).toString("base64")}`, import.meta.url);
