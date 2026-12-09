// Review Thread Resolution の起動条件と jobs.refresh.if の契約テスト。
// Run: node --test .github/scripts/review-thread-resolution-triggers.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const WORKFLOW_PATH = join(root, ".github/workflows/review-thread-resolution.yml");
const CODERABBIT = "coderabbitai[bot]";

// 直す前の定義（そのままの写し）。issue_comment と pull_request_review_comment を購読し、
// pull_request を購読せず、jobs.refresh に if が無かった。
const BEFORE = `name: Review Thread Resolution

on:
  pull_request_review:
    types: [submitted, edited, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  schedule:
    - cron: "17 18 * * *"
  workflow_dispatch:
    inputs:
      pr_number:
        description: PR number to refresh. Leave empty to refresh all open main PRs.
        required: false
        type: string
      wait_for_other_checks:
        description: Wait for other PR checks before evaluating review threads.
        required: false
        default: true
        type: boolean

jobs:
  refresh:
    uses: j5ik2o/ci/.github/workflows/review-thread-resolution.yml@v1
    permissions:
      contents: read
      checks: write
      statuses: write
      issues: read
      pull-requests: read
    with:
      pr_number: \${{ inputs.pr_number }}
      wait_for_other_checks: \${{ inputs.wait_for_other_checks }}
      base_branch: main
      required_context: Check unresolved comments
      skip_status_for_dependabot: "false"
      ci_ref: v1
`;

// 負の対照: ボットの本文なしレビューを飛ばす if は、新しい指摘やスレッド返信を取りこぼす。
const SKIP_BOT_NO_BODY_IF = `\${{ github.event_name != 'pull_request_review'
|| github.event.action != 'submitted'
|| github.event.review.user.type != 'Bot'
|| github.event.review.body != '' }}`;

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || line[i - 1] === " ")) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseInlineList(value) {
  const match = value.trim().match(/^\[(.*)\]$/);
  if (!match) return null;
  return match[1]
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function extractTopLevelSection(text, key) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start === -1) return [];
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) break;
    body.push(line);
  }
  return body;
}

function parseTriggers(text) {
  const lines = extractTopLevelSection(text, "on");
  const triggers = {};
  let currentEvent = null;
  let currentField = null;

  for (const raw of lines) {
    const line = stripComment(raw).trimEnd();
    if (!line.trim()) continue;

    const eventMatch = line.match(/^  ([a-z_]+):(?:\s*(.*))?$/);
    if (eventMatch) {
      currentEvent = eventMatch[1];
      currentField = null;
      triggers[currentEvent] = {};
      continue;
    }

    if (!currentEvent) continue;

    const fieldMatch = line.match(/^    ([a-z_]+):(?:\s*(.*))?$/);
    if (fieldMatch) {
      const [, field, rest = ""] = fieldMatch;
      currentField = field;
      const inline = parseInlineList(rest);
      if (inline) {
        triggers[currentEvent][field] = inline;
        currentField = null;
      } else if (rest.trim() === "") {
        triggers[currentEvent][field] = [];
      }
      continue;
    }

    if (currentField) {
      const itemMatch = line.match(/^      -\s+(.+)$/);
      if (itemMatch && Array.isArray(triggers[currentEvent][currentField])) {
        triggers[currentEvent][currentField].push(
          itemMatch[1].trim().replace(/^['"]|['"]$/g, ""),
        );
      }
    }
  }

  return triggers;
}

function parseRefreshJobIf(text) {
  const lines = extractTopLevelSection(text, "jobs");
  const refreshIndex = lines.findIndex((line) => /^  refresh:\s*$/.test(line));
  if (refreshIndex === -1) return undefined;

  for (let i = refreshIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^  [a-zA-Z0-9_-]+:\s*$/.test(line)) break;
    const ifMatch = line.match(/^    if:\s*(.*)$/);
    if (!ifMatch) continue;
    const rest = ifMatch[1].trim();
    if (rest === ">-" || rest === ">" || rest === "|-" || rest === "|") {
      const block = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].startsWith("      ")) block.push(lines[j].trim());
        else if (lines[j].trim() === "") block.push("");
        else break;
      }
      return block.join(" ").trim();
    }
    return rest;
  }

  return undefined;
}

function tokenizeExpression(source) {
  const unwrapped = source.trim().replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
  const tokens = [];
  let i = 0;

  while (i < unwrapped.length) {
    const ch = unwrapped[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const two = unwrapped.slice(i, i + 2);
    if (two === "||" || two === "&&" || two === "!=" || two === "==") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "!") {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      let str = "";
      while (end < unwrapped.length) {
        if (unwrapped[end] === "'" && unwrapped[end + 1] === "'") {
          str += "'";
          end += 2;
        } else if (unwrapped[end] === "'") {
          break;
        } else {
          str += unwrapped[end];
          end += 1;
        }
      }
      if (unwrapped[end] !== "'") throw new Error(`Unterminated string in expression: ${source}`);
      tokens.push({ type: "string", value: str });
      i = end + 1;
      continue;
    }
    const identMatch = unwrapped.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_.-]*/);
    if (identMatch) {
      tokens.push({ type: "ident", value: identMatch[0] });
      i += identMatch[0].length;
      continue;
    }
    throw new Error(`Unexpected token near "${unwrapped.slice(i)}" in expression: ${source}`);
  }

  return tokens;
}

function truthy(value) {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  return true;
}

function lookupPath(context, path) {
  if (path === "true") return true;
  if (path === "false") return false;
  if (path === "null") return null;
  let current = context;
  for (const part of path.split(".")) {
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

function evaluateExpression(source, context) {
  const tokens = tokenizeExpression(source);
  let pos = 0;

  function peek() {
    return tokens[pos];
  }

  function consume() {
    const token = tokens[pos];
    pos += 1;
    return token;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === "op" && peek().value === "||") {
      consume();
      const right = parseAnd();
      left = truthy(left) ? left : right;
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (peek()?.type === "op" && peek().value === "&&") {
      consume();
      const right = parseEquality();
      left = truthy(left) ? right : left;
    }
    return left;
  }

  function parseEquality() {
    let left = parseUnary();
    while (peek()?.type === "op" && (peek().value === "==" || peek().value === "!=")) {
      const op = consume().value;
      const right = parseUnary();
      const equal = (left ?? "") === (right ?? "");
      left = op === "==" ? equal : !equal;
    }
    return left;
  }

  function parseUnary() {
    if (peek()?.type === "!") {
      consume();
      return !truthy(parseUnary());
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const token = consume();
    if (!token) throw new Error(`Unexpected end of expression: ${source}`);
    if (token.type === "(") {
      const value = parseOr();
      const close = consume();
      if (close?.type !== ")") throw new Error(`Expected ')' in expression: ${source}`);
      return value;
    }
    if (token.type === "string") return token.value;
    if (token.type === "ident") return lookupPath(context, token.value);
    throw new Error(`Unexpected token ${token.value} in expression: ${source}`);
  }

  const result = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`Trailing token ${tokens[pos].value} in expression: ${source}`);
  }
  return result;
}

function parseWorkflow(text) {
  return {
    on: parseTriggers(text),
    refreshIf: parseRefreshJobIf(text),
  };
}

function sender(login) {
  return { login, type: login.endsWith("[bot]") ? "Bot" : "User" };
}

function prEvent(action, login, changes) {
  const payload = {
    action,
    sender: sender(login),
    pull_request: { number: 42 },
  };
  if (changes !== undefined) payload.changes = changes;
  return payload;
}

function reviewEvent(action, login, body) {
  return {
    action,
    sender: sender(login),
    review: { user: sender(login), body },
    pull_request: { number: 42 },
  };
}

function commentEvent(action, login) {
  return {
    action,
    sender: sender(login),
    comment: { user: sender(login), body: "comment" },
  };
}

const EVENTS = [
  { name: "人の push", event: "pull_request", payload: prEvent("synchronize", "j5ik2o"), expected: ["evaluated"] },
  { name: "ボットの push", event: "pull_request", payload: prEvent("synchronize", "dependabot[bot]"), expected: ["evaluated"] },
  { name: "PR を開く", event: "pull_request", payload: prEvent("opened", "j5ik2o"), expected: ["evaluated"] },
  { name: "PR を開き直す", event: "pull_request", payload: prEvent("reopened", "j5ik2o"), expected: ["evaluated"] },
  {
    name: "base を main に付け替える",
    event: "pull_request",
    payload: prEvent("edited", "j5ik2o", { base: { ref: { from: "feature" } } }),
    expected: ["evaluated"],
  },
  {
    name: "PR の本文の編集",
    event: "pull_request",
    payload: prEvent("edited", "j5ik2o", { body: { from: "old" } }),
    expected: ["skipped", "no run"],
  },
  {
    name: "PR のタイトルの編集",
    event: "pull_request",
    payload: prEvent("edited", "j5ik2o", { title: { from: "old" } }),
    expected: ["skipped", "no run"],
  },
  {
    name: "ボットの本文のあるレビュー",
    event: "pull_request_review",
    payload: reviewEvent("submitted", CODERABBIT, "Actionable comments posted: 2"),
    expected: ["evaluated"],
  },
  {
    name: "スレッドへの返信（本文の無いレビュー）",
    event: "pull_request_review",
    payload: reviewEvent("submitted", CODERABBIT, null),
    expected: ["evaluated"],
  },
  {
    name: "ボットの本文が空のレビュー",
    event: "pull_request_review",
    payload: reviewEvent("submitted", CODERABBIT, ""),
    expected: ["evaluated"],
  },
  {
    name: "ボットのレビューの編集",
    event: "pull_request_review",
    payload: reviewEvent("edited", CODERABBIT, "Actionable comments posted: 2"),
    expected: ["evaluated"],
  },
  {
    name: "レビューの却下",
    event: "pull_request_review",
    payload: reviewEvent("dismissed", CODERABBIT, null),
    expected: ["evaluated"],
  },
  {
    name: "スレッドへの返信のコメント",
    event: "pull_request_review_comment",
    payload: commentEvent("created", CODERABBIT),
    expected: ["no run"],
  },
  {
    name: "トップレベルの対応済み",
    event: "issue_comment",
    payload: commentEvent("created", "j5ik2o"),
    expected: ["no run"],
  },
  {
    name: "ボットの要約の編集",
    event: "issue_comment",
    payload: commentEvent("edited", CODERABBIT),
    expected: ["no run"],
  },
  { name: "毎日の再評価", event: "schedule", payload: {}, expected: ["evaluated"] },
  { name: "手で流す評価", event: "workflow_dispatch", payload: {}, expected: ["evaluated"] },
];

function outcome(workflow, { event, payload }) {
  if (!(event in workflow.on)) return "no run";
  const types = workflow.on[event]?.types;
  if (typeof payload.action === "string" && Array.isArray(types) && !types.includes(payload.action)) {
    return "no run";
  }
  if (workflow.refreshIf === undefined) return "evaluated";
  const context = { github: { event_name: event, event: payload }, inputs: {} };
  return truthy(evaluateExpression(workflow.refreshIf, context)) ? "evaluated" : "skipped";
}

function violations(workflow) {
  return EVENTS.filter((e) => !e.expected.includes(outcome(workflow, e))).map(
    (e) => `${e.name}: ${outcome(workflow, e)}（期待は ${e.expected.join(" か ")}）`,
  );
}

function currentWorkflow() {
  return parseWorkflow(readFileSync(WORKFLOW_PATH, "utf8"));
}

describe("Review Thread Resolution triggers", () => {
  it("runs only from PR events and skips only PR edits that keep the base", () => {
    const workflow = currentWorkflow();
    assert.equal("issue_comment" in workflow.on, false);
    assert.equal("pull_request_review_comment" in workflow.on, false);
    assert.deepEqual(workflow.on.pull_request?.branches, ["main"]);
    assert.deepEqual(workflow.on.pull_request?.types, ["opened", "synchronize", "reopened", "edited"]);
    assert.deepEqual(workflow.on.pull_request_review?.types, ["submitted", "edited", "dismissed"]);
    assert.equal("schedule" in workflow.on, true);
    assert.equal("workflow_dispatch" in workflow.on, true);
    assert.deepEqual(violations(workflow), []);
  });

  it("before the fix, comments ran on main and pushes and retargets got no status", () => {
    assert.deepEqual(violations(parseWorkflow(BEFORE)), [
      "人の push: no run（期待は evaluated）",
      "ボットの push: no run（期待は evaluated）",
      "PR を開く: no run（期待は evaluated）",
      "PR を開き直す: no run（期待は evaluated）",
      "base を main に付け替える: no run（期待は evaluated）",
      "スレッドへの返信のコメント: evaluated（期待は no run）",
      "トップレベルの対応済み: evaluated（期待は no run）",
      "ボットの要約の編集: evaluated（期待は no run）",
    ]);
  });

  it("without edited, a retarget to main gets no status", () => {
    const workflow = currentWorkflow();
    workflow.on.pull_request = { branches: ["main"], types: ["opened", "synchronize", "reopened"] };
    workflow.refreshIf = undefined;
    assert.deepEqual(violations(workflow), ["base を main に付け替える: no run（期待は evaluated）"]);
  });

  it("without refresh if, body and title edits are evaluated unnecessarily", () => {
    const workflow = currentWorkflow();
    workflow.refreshIf = undefined;
    assert.deepEqual(violations(workflow), [
      "PR の本文の編集: evaluated（期待は skipped か no run）",
      "PR のタイトルの編集: evaluated（期待は skipped か no run）",
    ]);
  });

  it("an if that skips bot reviews with no body misses new threads", () => {
    const workflow = currentWorkflow();
    workflow.refreshIf = SKIP_BOT_NO_BODY_IF;
    assert.deepEqual(violations(workflow), [
      "PR の本文の編集: evaluated（期待は skipped か no run）",
      "PR のタイトルの編集: evaluated（期待は skipped か no run）",
      "スレッドへの返信（本文の無いレビュー）: skipped（期待は evaluated）",
      "ボットの本文が空のレビュー: skipped（期待は evaluated）",
    ]);
  });
});
