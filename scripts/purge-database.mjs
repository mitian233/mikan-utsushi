#!/usr/bin/env node
// 清空线上 Durable Object 里的全部数据（所有群、所有私聊的聊天记录、记忆、
// 队列和进行中的任务），并重建一个全新的空库。
//
// 原理：Durable Object 只能按类删除，所以脚本自动做两次部署：
//   1) 新增一条 deleted_classes 迁移并暂时去掉绑定 -> 该类所有对象和存储被删除
//   2) 新增一条 new_sqlite_classes 迁移并恢复绑定 -> 同名类重新建回来，对象是空库
// 迁移 tag 自动按现有 vN 递增，第二次部署会把新迁移写回 wrangler.jsonc。
//
// 用法：
//   node scripts/purge-database.mjs           # 交互确认后执行
//   node scripts/purge-database.mjs --yes     # 跳过确认
//   node scripts/purge-database.mjs --dry-run # 只打印将要做的改动和命令
//
// 注意：部署会上线当前工作区代码（包括还没提交的提示词）。
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import readline from "node:readline";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DIR = path.join(REPO_ROOT, "apps", "worker");
const CONFIG_PATH = path.join(WORKER_DIR, "wrangler.jsonc");
const TEMP_CONFIG_PATH = path.join(WORKER_DIR, "wrangler.purge-delete.jsonc");
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const assumeYes = args.has("--yes");

function stripCommentsAndTrailingCommas(text) {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];
    if (inLineComment) {
      if (c === "\n") {
        inLineComment = false;
        out += c;
      }
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && n === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i += 1;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && n === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (c === "/" && n === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += c;
  }

  // 去掉对象/数组结尾多余的逗号，字符串内部的逗号保持不动。
  let cleaned = "";
  inString = false;
  for (let i = 0; i < out.length; i += 1) {
    const c = out[i];
    if (inString) {
      cleaned += c;
      if (c === "\\") {
        cleaned += out[i + 1] ?? "";
        i += 1;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      cleaned += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += c;
  }
  return cleaned;
}

function parseJsonc(text) {
  return JSON.parse(stripCommentsAndTrailingCommas(text));
}

function findBlockEnd(text, openIndex) {
  const open = text[openIndex];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error(`无法在 wrangler.jsonc 中找到 ${open} 对应的 ${close}`);
}

function formatMigration(entry) {
  const lines = Object.entries(entry).map(([key, value]) => {
    const rendered = Array.isArray(value) && value.every((v) => typeof v === "string")
      ? `[${value.map((v) => JSON.stringify(v)).join(", ")}]`
      : JSON.stringify(value);
    return `      ${JSON.stringify(key)}: ${rendered},`;
  });
  return `    {\n${lines.join("\n")}\n    }`;
}

function replaceMigrations(text, migrations) {
  const keyIndex = text.indexOf('"migrations"');
  if (keyIndex < 0) throw new Error("wrangler.jsonc 里没有 migrations");
  const openIndex = text.indexOf("[", keyIndex);
  if (openIndex < 0) throw new Error("无法定位 migrations 数组");
  const closeIndex = findBlockEnd(text, openIndex);
  const body = migrations.map(formatMigration).join(",\n");
  return `${text.slice(0, openIndex)}[\n${body},\n  ]${text.slice(closeIndex + 1)}`;
}

function nextMigrationTags(migrations) {
  let max = 0;
  for (const migration of migrations) {
    const match = /^v(\d+)$/.exec(migration?.tag ?? "");
    if (match) max = Math.max(max, Number(match[1]));
  }
  return [`v${max + 1}`, `v${max + 2}`];
}

function runWrangler(argv) {
  const result = spawnSync("pnpm", ["exec", "wrangler", ...argv], {
    cwd: WORKER_DIR,
    encoding: "utf8",
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { status: result.status ?? 1, output };
}

function askConfirmation(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "yes");
    });
  });
}

async function main() {
  const originalText = readFileSync(CONFIG_PATH, "utf8");
  const config = parseJsonc(originalText);
  const migrations = Array.isArray(config.migrations) ? config.migrations : [];
  const binding = config.durable_objects?.bindings?.[0];
  const className = binding?.class_name ?? "GroupChatAgent";
  const [deleteTag, createTag] = nextMigrationTags(migrations);

  const deleteMigration = { tag: deleteTag, deleted_classes: [className] };
  const createMigration = { tag: createTag, new_sqlite_classes: [className] };
  const nextMigrations = [...migrations, deleteMigration, createMigration];

  console.log(`Worker:      ${config.name}`);
  console.log(`Durable Object 类: ${className}`);
  console.log(`新增迁移:    ${deleteTag}（删除类） -> ${createTag}（重建类）`);
  console.log("将删除:      所有群和私聊的聊天记录、记忆、队列、进行中的任务");
  console.log("将发布:      当前工作区代码（含未提交改动）");
  if (config.vars?.TURN_DEBUG_ENABLED === "true") {
    console.log("提醒:        TURN_DEBUG_ENABLED 当前是 true，新对话原文会写进 qq_turn_debug 表");
  }

  if (dryRun) {
    const deleteConfig = parseJsonc(originalText);
    delete deleteConfig.durable_objects;
    deleteConfig.migrations = [...migrations, deleteMigration];
    console.log("\n[dry-run] 第 1 次部署配置（去掉绑定并删除类）:");
    console.log(JSON.stringify(deleteConfig.migrations, null, 2));
    console.log(
      `[dry-run] 之后运行: pnpm exec wrangler deploy -c ${path.basename(TEMP_CONFIG_PATH)} （在 apps/worker 下）`,
    );
    console.log(`[dry-run] 第 2 次部署: pnpm exec wrangler deploy （wrangler.jsonc 加回绑定并新增 ${createTag}）`);
    return 0;
  }

  if (!assumeYes && !(await askConfirmation("确认清空并重建？输入 yes 继续: "))) {
    console.log("已取消");
    return 1;
  }

  // 第 1 次部署：去掉绑定 + 删除类。
  const deleteConfig = parseJsonc(originalText);
  delete deleteConfig.durable_objects;
  deleteConfig.migrations = [...migrations, deleteMigration];
  writeFileSync(TEMP_CONFIG_PATH, `${JSON.stringify(deleteConfig, null, 2)}\n`);

  console.log("\n第 1/2 次部署：删除 Durable Object 类及全部数据…");
  const first = runWrangler(["deploy", "-c", path.basename(TEMP_CONFIG_PATH)]);
  console.log(first.output);
  try {
    unlinkSync(TEMP_CONFIG_PATH);
  } catch {
    // 临时配置不存在也无妨
  }
  if (first.status !== 0) {
    console.error("第 1 次部署失败，wrangler.jsonc 未改动，数据未被删除。");
    return 1;
  }

  // 第 2 次部署：把两条迁移写回 wrangler.jsonc 并重建类。
  const finalText = replaceMigrations(originalText, nextMigrations);
  writeFileSync(CONFIG_PATH, finalText);
  console.log("\n第 2/2 次部署：重建类（对象将从空库开始）…");
  const second = runWrangler(["deploy"]);
  console.log(second.output);
  if (second.status !== 0) {
    console.error(
      "第 2 次部署失败：类已被删除，数据已清空。wrangler.jsonc 已写入新迁移，直接重新运行 pnpm exec wrangler deploy 即可重建。",
    );
    return 1;
  }

  const urlMatch = /https:\/\/[^\s]+\.workers\.dev/.exec(second.output);
  if (urlMatch) {
    const healthUrl = `${urlMatch[0]}/health`;
    const health = runCurl(healthUrl);
    console.log(`健康检查 ${healthUrl}: ${health}`);
  }
  console.log(`\n完成。wrangler.jsonc 已记录新迁移 ${deleteTag}、${createTag}，请备份本地配置。`);
  return 0;
}

function runCurl(url) {
  const result = spawnSync("curl", ["-s", "-m", "15", url], { encoding: "utf8" });
  return (result.stdout ?? result.stderr ?? "").trim() || `curl 退出码 ${result.status}`;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
