import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const distDirectory = resolve("dist");
const loaderHtmlPath = resolve(distDirectory, "src/scopes/drive-loader/index.html");
const loaderHtml = await readFile(loaderHtmlPath, "utf8");
const moduleSource = loaderHtml.match(/<script[^>]+type=["']module["'][^>]+src=["']([^"']+)["']/i)?.[1];

if (!moduleSource || moduleSource.endsWith(".ts")) {
  throw new Error("Drive 下载组件未被 Vite 正确构建：index.html 仍指向源码或缺少模块脚本。");
}

const loaderScriptPath = resolve(distDirectory, moduleSource.replace(/^\//, ""));
await access(loaderScriptPath);
const loaderScript = await readFile(loaderScriptPath, "utf8");

if (!loaderScript.includes("drive-loader-ready")) {
  throw new Error("Drive 下载组件缺少就绪握手，已阻止生成不可用的扩展包。");
}

const manifestPath = resolve(distDirectory, "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
for (const entry of manifest.content_scripts || []) {
  if (entry.world === "MAIN") {
    for (const jsFile of entry.js || []) {
      if (String(jsFile).includes("-loader-")) {
        throw new Error(`MAIN world 内容脚本不能使用动态 loader 包装：${jsFile}`);
      }
      await access(resolve(distDirectory, jsFile));
    }
  }
}

console.log(`Drive loader verified: ${moduleSource}`);
console.log("MAIN world content scripts verified: self-contained");
