import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  filterEvidenceBackedFindings,
  mergeAndDeduplicateFindings,
} from "../core/arbiter.mjs";
import {
  normalizeTicketInput,
  validateTicketEnvelope,
} from "../core/intake-adapters.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFinding(overrides) {
  return {
    id: "F-1",
    severity: "P0",
    category: "correctness",
    title: "Default finding title",
    location: "src/order.ts:42",
    evidence: "第 42 行未校验入参直接写入数据库",
    attackPathOrRepro: "提交非法参数触发异常",
    blastRadius: "核心订单流程受损",
    minimalFix: "补充参数校验",
    verification: "补充单元测试验证",
    ...overrides,
  };
}

describe("TK-03 P1-4: Chinese & English finding deduplication (Dice + line distance guard)", () => {
  it("preserves all 3 exact same-file far-line Chinese P0 pairs without false merging", () => {
    // Repro 1: src/order.ts:20 (security) vs src/order.ts:250 (correctness)
    const merged1 = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "REV-1",
            severity: "P0",
            category: "security",
            title: "订单接口未校验权限",
            location: "src/order.ts:20",
            evidence: "第 20 行未校验调用方权限直接放行查询",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "RT-1",
            severity: "P0",
            category: "correctness",
            title: "订单接口未校验参数",
            location: "src/order.ts:250",
            evidence: "第 250 行未校验订单金额参数直接写入",
          }),
        ],
      },
    );
    assert.equal(merged1.p0.length, 2, "REV-1 and RT-1 (230 lines apart) must both be preserved");
    assert.deepEqual(merged1.p0.map((f) => f.id).sort(), ["REV-1", "RT-1"]);

    // Repro 2: src/api.ts:30 (correctness) vs src/api.ts:280 (correctness)
    const merged2 = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "REV-2",
            severity: "P0",
            category: "correctness",
            title: "创建订单接口缺少参数校验",
            location: "src/api.ts:30",
            evidence: "第 30 行创建订单分支缺少参数校验导致负数下单",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "RT-2",
            severity: "P0",
            category: "correctness",
            title: "取消订单接口缺少状态校验",
            location: "src/api.ts:280",
            evidence: "第 280 行取消订单分支缺少状态校验导致已支付订单被取消",
          }),
        ],
      },
    );
    assert.equal(merged2.p0.length, 2, "REV-2 and RT-2 (250 lines apart) must not bypass line-distance check");
    assert.deepEqual(merged2.p0.map((f) => f.id).sort(), ["REV-2", "RT-2"]);

    // Repro 3: src/auth.ts:15 (security) vs src/auth.ts:320 (security) — short title subset
    const merged3 = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "REV-3",
            severity: "P0",
            category: "security",
            title: "未校验权限",
            location: "src/auth.ts:15",
            evidence: "第 15 行未校验权限导致普通用户可访问配置",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "RT-3",
            severity: "P0",
            category: "security",
            title: "管理员删除接口未校验权限且未记录审计日志",
            location: "src/auth.ts:320",
            evidence: "第 320 行管理员删除接口未校验权限且未记录审计日志",
          }),
        ],
      },
    );
    assert.equal(merged3.p0.length, 2, "REV-3 short title must not be swallowed by RT-3 via minSize inflation");
    assert.deepEqual(merged3.p0.map((f) => f.id).sort(), ["REV-3", "RT-3"]);
  });

  it("prevents short-subset, boilerplate, and far-line English false merges while still merging genuine duplicates", () => {
    // Short subset even at close lines (lineDist = 5 <= 15) must NOT merge under Dice
    const closeSubset = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "S-1",
            category: "security",
            title: "未校验权限",
            location: "src/auth.ts:15",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "S-2",
            category: "security",
            title: "管理员删除接口未校验权限且未记录审计日志",
            location: "src/auth.ts:20",
          }),
        ],
      },
    );
    assert.equal(closeSubset.p0.length, 2);

    // Boilerplate CJK filler words at close lines must NOT merge distinct endpoints
    const boilerplateDistinct = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "BP-1",
            category: "correctness",
            title: "创建接口存在问题",
            location: "src/order.ts:10",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "BP-2",
            category: "correctness",
            title: "删除接口存在问题",
            location: "src/order.ts:14",
          }),
        ],
      },
    );
    assert.equal(boilerplateDistinct.p0.length, 2);

    // Far-line English distinct methods in same file must NOT merge
    const farEnglish = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "EN-1",
            category: "security",
            title: "SQL injection in searchUsers",
            location: "src/users.ts:20",
            evidence: "Line 20 concatenates raw SQL filter into searchUsers()",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "EN-2",
            category: "security",
            title: "SQL injection in deleteUsers",
            location: "src/users.ts:220",
            evidence: "Line 220 concatenates raw SQL filter into deleteUsers()",
          }),
        ],
      },
    );
    assert.equal(farEnglish.p0.length, 2);

    // Genuine Chinese duplicate within 15 lines (lineDist = 2) merges and keeps P0 over P1
    const trueZhDup = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "ZH-P1",
            severity: "P1",
            category: "concurrency",
            title: "订单创建接口未校验幂等键",
            location: "src/order.ts:88",
            evidence: "第 88 行未校验请求头幂等键直接写入订单表",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "ZH-P0",
            severity: "P0",
            category: "concurrency",
            title: "订单创建接口缺少幂等键校验",
            location: "src/order.ts:90",
            evidence: "第 90 行未加锁校验幂等键导致重复扣款",
          }),
        ],
      },
    );
    assert.equal(trueZhDup.p0.length, 1);
    assert.equal(trueZhDup.p0[0].id, "ZH-P0");
    assert.equal(trueZhDup.p1.length, 0);

    // Boundary check: lineDist === 15 merges, lineDist === 16 does NOT merge for partial overlap
    const boundary15 = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "B15-A",
            severity: "P1",
            category: "concurrency",
            title: "订单创建接口未校验幂等键",
            location: "src/order.ts:80",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "B15-B",
            severity: "P0",
            category: "concurrency",
            title: "订单创建接口缺少幂等键校验",
            location: "src/order.ts:95",
          }),
        ],
      },
    );
    assert.equal(boundary15.p0.length, 1);
    assert.equal(boundary15.p1.length, 0);

    const boundary16 = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "B16-A",
            severity: "P0",
            category: "concurrency",
            title: "订单创建接口未校验幂等键",
            location: "src/order.ts:80",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "B16-B",
            severity: "P0",
            category: "concurrency",
            title: "订单创建接口缺少幂等键校验",
            location: "src/order.ts:96",
          }),
        ],
      },
    );
    assert.equal(boundary16.p0.length, 2, "lineDist=16 > 15 must not merge partial overlap (~0.70)");

    // Far-line strictly identical normalized title still deduplicates
    const farExact = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "EX-1",
            severity: "P1",
            category: "security",
            title: "订单支付回调未校验签名",
            location: "src/pay.ts:10",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "EX-2",
            severity: "P0",
            category: "security",
            title: "订单支付回调未校验签名！",
            location: "src/pay.ts:55",
          }),
        ],
      },
    );
    assert.equal(farExact.p0.length, 1);
    assert.equal(farExact.p0[0].id, "EX-2");
    assert.equal(farExact.p1.length, 0);

    // Genuine English duplicate within 15 lines (including #L and :line:col formats) merges
    const trueEnDup = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "EN-P1",
            severity: "P1",
            category: "concurrency",
            title: "TOCTOU oversell race in reserveInventory",
            location: "src/orders.mjs:44:5",
            evidence: "Line 44 reads stock before awaiting payment without lock",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "EN-P0",
            severity: "P0",
            category: "concurrency",
            title: "Race condition oversell in reserveInventory",
            location: "src/orders.mjs#L46-L52",
            evidence: "Lines 46-52 decrement stock without transaction lock",
          }),
        ],
      },
    );
    assert.equal(trueEnDup.p0.length, 1);
    assert.equal(trueEnDup.p0[0].id, "EN-P0");
    assert.equal(trueEnDup.p1.length, 0);

    // Line-range interval overlap & extended location formats (:L42, :42:5-48:10)
    const rangeOverlap = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "RNG-P1",
            severity: "P1",
            category: "concurrency",
            title: "订单创建接口未校验幂等键",
            location: "src/order.ts:42-60",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "RNG-P0",
            severity: "P0",
            category: "concurrency",
            title: "订单创建接口缺少幂等键校验",
            location: "src/order.ts:L58",
          }),
        ],
      },
    );
    assert.equal(rangeOverlap.p0.length, 1, "Line 58 inside range 42-60 has interval distance 0 and must merge");
    assert.equal(rangeOverlap.p0[0].id, "RNG-P0");
    assert.equal(rangeOverlap.p1.length, 0);

    const colRangeOverlap = mergeAndDeduplicateFindings(
      {
        source: "reviewer",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "COL-P1",
            severity: "P1",
            category: "concurrency",
            title: "订单创建接口未校验幂等键",
            location: "src/order.ts:42:5-48:10",
          }),
        ],
      },
      {
        source: "redteam",
        verdict: "BLOCK",
        findings: [
          makeFinding({
            id: "COL-P0",
            severity: "P0",
            category: "concurrency",
            title: "订单创建接口缺少幂等键校验",
            location: "src/order.ts:47",
          }),
        ],
      },
    );
    assert.equal(colRangeOverlap.p0.length, 1);
    assert.equal(colRangeOverlap.p0[0].id, "COL-P0");
  });
});

describe("TK-03 P1-5: Zero-FUD rules for Chinese & case-insensitive English findings", () => {
  it("accepts all 3 legitimate findings that were previously false-positively dropped", () => {
    const report = {
      source: "reviewer",
      verdict: "BLOCK",
      findings: [
        makeFinding({
          id: "OK-SHOULD",
          title: "已支付订单允许被取消",
          location: "src/order.ts:120",
          evidence: "订单状态为已支付时应该拒绝取消，但当前分支直接将状态置为已取消",
        }),
        makeFinding({
          id: "OK-RANGE",
          title: "高并发竞态超卖",
          location: "src/order.ts:42-48",
          evidence: "第42-48行在高并发下可能发生竞态超卖，且无幂等保护",
        }),
        makeFinding({
          id: "OK-LINE-CAP",
          title: "Empty payload crash",
          location: "src/handler.ts:42",
          evidence: "Line 42 might fail when payload is empty",
        }),
        // Additional valid false-positive regression checks
        makeFinding({
          id: "OK-SHOULD-CONTRACT",
          title: "未登录访问未拦截",
          location: "src/auth.ts:18",
          evidence: "未登录请求应该拦截并返回错误提示，但当前分支直接放行了",
        }),
        makeFinding({
          id: "OK-L-RANGE",
          title: "Null dereference on empty body",
          location: "src/api.ts:42",
          evidence: "L42-L48 could crash when body is null",
        }),
        makeFinding({
          id: "OK-RETURNS-CAP",
          title: "Server error on expired token",
          location: "src/jwt.ts:30",
          evidence: "Returns 500 instead of 401 and might break client retry",
        }),
        makeFinding({
          id: "OK-SHORT-PATH",
          title: "Env config exposure",
          location: ".env",
          evidence: "第 3 行直接返回了明文密钥且未脱敏",
        }),
        // Standard Chinese defect phrasings with intervening objects/verbs ("未对X进行/做校验", "未做判空/幂等")
        makeFinding({
          id: "OK-WEIDUI-STATUS",
          title: "已支付订单未校验状态",
          location: "src/order.ts:121",
          evidence: "订单状态为已支付时应该拒绝取消，但当前逻辑未对状态进行校验，建议增加状态检查",
        }),
        makeFinding({
          id: "OK-WEIDUI-PARAM",
          title: "输入参数未校验",
          location: "src/order.ts:122",
          evidence: "未对输入参数做校验，可能导致越权",
        }),
        makeFinding({
          id: "OK-MEIYOU-AUTH",
          title: "用户身份未鉴权",
          location: "src/auth.ts:55",
          evidence: "没有对用户身份进行鉴权，可能导致越权访问",
        }),
        makeFinding({
          id: "OK-WEIZUO-IDEMPOTENCY",
          title: "并发未做幂等处理",
          location: "src/pay.ts:88",
          evidence: "当并发请求到达时，未做幂等处理可能导致重复扣款",
        }),
        makeFinding({
          id: "OK-WEIZUO-NULL",
          title: "未做判空处理",
          location: "src/user.ts:30",
          evidence: "该函数未做判空处理，可能触发空指针崩溃",
        }),
        makeFinding({
          id: "OK-WEIDUI-LIMIT",
          title: "分页未做上限限制",
          location: "src/list.ts:19",
          evidence: "未对分页参数做上限限制，可能导致内存溢出",
        }),
      ],
    };

    const { accepted, rejected } = filterEvidenceBackedFindings(report);
    assert.equal(rejected.length, 0, `Unexpectedly rejected valid findings: ${JSON.stringify(rejected)}`);
    assert.equal(accepted.length, 13);
  });

  it("rejects all pure Chinese FUD, bare risk words, English FUD, and vague/punctuated locations without ReDoS", () => {
    const report = {
      source: "redteam",
      verdict: "BLOCK",
      findings: [
        // Exact FUD repros from TK-03
        makeFinding({
          id: "FUD-PRIV",
          title: "疑似越权",
          location: "src/auth.ts:10",
          evidence: "这里可能存在越权风险，建议关注并优化一下",
        }),
        makeFinding({
          id: "FUD-DEADLOCK",
          title: "疑似死锁",
          location: "src/db.ts:20",
          evidence: "并发写入可能会导致死锁问题，建议重构",
        }),
        makeFinding({
          id: "FUD-LOC-ALL",
          title: "所有文件存在隐患",
          location: "所有文件",
          evidence: "第 42 行未校验调用方权限导致越权访问",
        }),
        makeFinding({
          id: "FUD-LOC-PUNCT",
          title: "位置带中文句号",
          location: "未知。",
          evidence: "第 42 行未校验调用方权限导致越权访问",
        }),
        // Additional FUD negative cases
        makeFinding({
          id: "FUD-LEAK",
          title: "疑似内存泄漏",
          location: "src/cache.ts:15",
          evidence: "这里可能存在内存泄漏风险，建议后续排查优化",
        }),
        makeFinding({
          id: "FUD-DEL-OVERWRITE",
          title: "疑似删除覆盖",
          location: "src/store.ts:33",
          evidence: "批量删除操作似乎不太安全，可能会出现数据覆盖问题，建议考虑重构",
        }),
        makeFinding({
          id: "FUD-VAGUE-BOUNDARY",
          title: "边界考虑不足",
          location: "src/calc.ts:12",
          evidence: "这里看起来可能缺少一些边界考虑，建议优化一下逻辑",
        }),
        makeFinding({
          id: "FUD-SHOULD-BE",
          title: "推测性应该会",
          location: "src/worker.ts:9",
          evidence: "这里应该会有空指针问题，建议修复一下",
        }),
        makeFinding({
          id: "FUD-VAGUE-OPT",
          title: "泛化优化建议",
          location: "src/worker.ts:11",
          evidence: "这里可能未对性能做优化，也没有做好架构设计，建议重构",
        }),
        makeFinding({
          id: "FUD-EN-CASE",
          title: "Speculative English without anchor",
          location: "src/app.ts:10",
          evidence: "This might cause a problem and seems risky overall",
        }),
        // Additional vague locations
        makeFinding({ id: "FUD-LOC-1", location: "全部文件", evidence: "第 10 行未校验入参" }),
        makeFinding({ id: "FUD-LOC-2", location: "多个地方", evidence: "第 10 行未校验入参" }),
        makeFinding({ id: "FUD-LOC-3", location: "整个系统", evidence: "第 10 行未校验入参" }),
        makeFinding({ id: "FUD-LOC-4", location: "全仓", evidence: "第 10 行未校验入参" }),
        makeFinding({ id: "FUD-LOC-5", location: "所有文件！", evidence: "第 10 行未校验入参" }),
        makeFinding({ id: "FUD-LOC-6", location: "unknown.", evidence: "Line 10 returns 500 on null" }),
        makeFinding({ id: "FUD-LOC-7", location: "（多个文件）", evidence: "第 10 行未校验入参" }),
        makeFinding({ id: "FUD-LOC-8", location: "无。。", evidence: "第 10 行未校验入参" }),
      ],
    };

    const { accepted, rejected } = filterEvidenceBackedFindings(report);
    assert.equal(accepted.length, 0, `Unexpectedly accepted FUD findings: ${JSON.stringify(accepted)}`);
    assert.equal(rejected.length, report.findings.length);

    // Polynomial ReDoS regression guard on CONCRETE_PROOF_ANCHOR_RE
    const start = Date.now();
    const redosCheck = filterEvidenceBackedFindings({
      source: "redteam",
      verdict: "BLOCK",
      findings: [
        makeFinding({
          id: "REDOS-1",
          location: "src/app.ts:1",
          evidence: `可能${"a".repeat(50000)}(`,
        }),
        makeFinding({
          id: "REDOS-2",
          location: "src/app.ts:2",
          evidence: `可能${"a/".repeat(25000)}.xyz`,
        }),
        makeFinding({
          id: "REDOS-3",
          location: "src/app.ts:3",
          evidence: `可能${"a( ".repeat(10000)}`,
        }),
        makeFinding({
          id: "REDOS-LOC-1",
          location: `a${" ".repeat(50000)}b`,
          evidence: "第 1 行未校验入参直接写入",
        }),
        makeFinding({
          id: "REDOS-LOC-2",
          location: `a${".".repeat(50000)}b`,
          evidence: "第 2 行未校验入参直接写入",
        }),
      ],
    });
    const elapsedMs = Date.now() - start;
    assert.equal(redosCheck.accepted.length, 2);
    assert.equal(redosCheck.rejected.length, 3);
    assert.ok(elapsedMs < 500, `Arbiter Zero-FUD & location checks must stay linear-time (took ${elapsedMs}ms)`);
  });
});

describe("TK-03 P1-6: extractExplicitTicketId tech-standard filtering, underscore boundaries & multi-segment IDs", () => {
  it("never extracts tech standards or underscore-embedded tokens as ticket IDs and falls back to stable MANUAL-* ID", async () => {
    const tmp = makeTempDir("agy-tf-p16-");
    try {
      const nonIdInputs = [
        "支持 UTF-8 文件名导出\n验收标准：\n1. CSV 带 BOM",
        "为回调增加 SHA-256 签名验证",
        "检查环境变量 MAX_UTF-8 或 USER_AUTH-1",
        "升级 TLS-1 与 AES-256 加密，兼容 ISO-8601 和 RFC-7231 标准",
        "兼容 HTTP-2、HTTPS-2、BASE-64、EC-256、S3-1、GPT-4、NODE-20、ES-2022、K8S-1、ECMA-262、IEEE-754、HMAC-256、JWT-1、OAUTH-2、PKCS-7、X509-1、IPV-6、IP-4 与 TLS-1.3",
        "支持 ED-25519、X-25519 密钥协商与 SQL-92 及 FIPS-140-3 合规检查",
        "忽略下划线前缀 FOO_T-2026-001 与后缀 T-2026-001_DRAFT",
        "忽略非法下划线包裹 FOO__T-2026-001__、__T-2026-001__BAR、_T-2026-001_、___T-2026-001___ 与 __T-2026-001",
        "工单：支持 UTF-8 文件名导出",
        "__工单__：支持 __UTF-8__ 文件名导出",
        "排查日志问题\nUSER_ID: SHA-256",
        // Prose "X ID:" / CJK "用户ID:" / cross-line "ID:\nUTF-8" must NOT bypass blacklist
        "用户ID: SHA-256 脱敏逻辑修复",
        "按订单ID：AES-256 加密存储",
        "修复 user ID: SHA-256 脱敏逻辑",
        "日志字段 trace ID: ISO-8601 格式",
        "请求头携带 session ID: JWT-1 校验失败",
        "请检查用户 ID：\nUTF-8 编码需要兼容",
      ];

      for (const raw of nonIdInputs) {
        const ticket = await normalizeTicketInput(raw, tmp);
        assert.match(
          ticket.id,
          /^MANUAL-[0-9A-F]{8}$/,
          `Expected MANUAL-* fallback for input '${raw}', got '${ticket.id}'`,
        );
        assert.equal(validateTicketEnvelope(ticket).ok, true);
      }

      // Verify deterministic stable MANUAL-* ID
      const first = await normalizeTicketInput("支持 UTF-8 文件名导出", tmp);
      const second = await normalizeTicketInput("支持 UTF-8 文件名导出", tmp);
      assert.equal(first.id, second.id);

      // Linear-time O(N) guard on large input with repeated blacklisted tokens (no O(N^2) prefix slicing)
      const largeSingleLine = `支持 ${"UTF-8 ".repeat(15000)}导出`;
      const start = Date.now();
      const largeTicket = await normalizeTicketInput(largeSingleLine, tmp);
      const elapsedMs = Date.now() - start;
      assert.match(largeTicket.id, /^MANUAL-[0-9A-F]{8}$/);
      assert.ok(elapsedMs < 500, `extractExplicitTicketId must stay O(N) on large inputs (took ${elapsedMs}ms)`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("extracts valid ticket IDs including year segments, skipping preceding tech standards, honors line-start explicit labels, and cleans titles", async () => {
    const tmp = makeTempDir("agy-tf-p16-ok-");
    try {
      const expectedCases = [
        ["T-2026-001 修复订单超时", "T-2026-001", null],
        ["工单：T-ZH-02：修复登录鉴权SQL注入漏洞", "T-ZH-02", "修复登录鉴权SQL注入漏洞"],
        ["实现 PROJ-API-42 导出流式分页", "PROJ-API-42", null],
        ["T-104: Fix inventory oversell race", "T-104", "Fix inventory oversell race"],
        ["支持 UTF-8 与 SHA-256 签名后完成 PROJ-2026-42 回调校验", "PROJ-2026-42", null],
        ["Ticket: ISO-101 Implement compliance audit", "ISO-101", null],
        ["ID: ES-42: 修复全文索引分页", "ES-42", "修复全文索引分页"],
        ["工单：EC-10：升级签名曲线", "EC-10", "升级签名曲线"],
        ["**工单**：RFC-99：对齐响应头规范", "RFC-99", "对齐响应头规范"],
        ["**工单**：**RFC-99**：对齐响应头规范", "RFC-99", "对齐响应头规范"],
        ["__工单__：__RFC-99__：对齐响应头规范", "RFC-99", "对齐响应头规范"],
        ["**T-104**: Fix bug", "T-104", "Fix bug"],
        ["__T-104__: Fix bug", "T-104", "Fix bug"],
        ["**T-104: Fix bug**", "T-104", "Fix bug"],
        ["**T-104：修复订单超卖**", "T-104", "修复订单超卖"],
        ["__T-104: Fix bug__", "T-104", "Fix bug"],
        ["**T-104**: **Fix bug**", "T-104", "**Fix bug**"],
        ["**ID:** **ISO-202**: 补齐合规审计", "ISO-202", "补齐合规审计"],
        ["导出改造\nTicket ID: SHA-100", "SHA-100", null],
      ];

      for (const [raw, expectedId, expectedTitle] of expectedCases) {
        const ticket = await normalizeTicketInput(raw, tmp);
        assert.equal(ticket.id, expectedId, `For input '${raw}', expected '${expectedId}', got '${ticket.id}'`);
        if (expectedTitle !== null) {
          assert.equal(ticket.title, expectedTitle, `For input '${raw}', expected cleaned title '${expectedTitle}', got '${ticket.title}'`);
        }
        assert.equal(validateTicketEnvelope(ticket).ok, true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TK-03 P2-3: Numbered/bilingual/bold headings & year-list bullet guard", () => {
  it("parses numbered, Chinese-numeral, bilingual, and bold-wrapped headings and inline labels", async () => {
    const tmp = makeTempDir("agy-tf-p23-");
    try {
      const numberedAndBilingual = [
        "# T-2026-005 订单幂等与合规改造",
        "",
        "## 1. 目标",
        "为订单创建接口补充分布式幂等保护。",
        "",
        "## 2. 验收标准",
        "1、相同幂等键并发请求只落库一笔订单",
        "2、重复请求返回已有订单号",
        "",
        "## 一、非目标",
        "- 不重构历史对账脚本",
        "",
        "## 约束条件 / Constraints",
        "- 保持现有响应字段向后兼容",
        "",
        "## (3) 风险提示（Risk Hints）",
        "- 高并发下的锁竞争",
        "",
        "## 四、待确认问题 (Open Questions)",
        "- 幂等键 TTL 是否统一为 24 小时？",
      ].join("\n");

      const t1 = await normalizeTicketInput(numberedAndBilingual, tmp);
      assert.equal(t1.id, "T-2026-005");
      assert.equal(t1.goal, "为订单创建接口补充分布式幂等保护。");
      assert.deepEqual(t1.acceptanceCriteria, [
        "相同幂等键并发请求只落库一笔订单",
        "重复请求返回已有订单号",
      ]);
      assert.deepEqual(t1.nonGoals, ["不重构历史对账脚本"]);
      assert.deepEqual(t1.constraints, ["保持现有响应字段向后兼容"]);
      assert.ok(t1.riskHints.includes("高并发下的锁竞争"));
      assert.deepEqual(t1.openQuestions, ["幂等键 TTL 是否统一为 24 小时？"]);

      // Parenthetical bilingual heading & Chinese numeral AC heading
      const bilingualParen = [
        "# 导出功能改造",
        "## 一、验收标准",
        "- 支持大文件流式导出",
        "## 验收标准 (Acceptance Criteria)",
        "- 导出失败自动清理临时文件",
      ].join("\n");
      const t2 = await normalizeTicketInput(bilingualParen, tmp);
      assert.deepEqual(t2.acceptanceCriteria, [
        "支持大文件流式导出",
        "导出失败自动清理临时文件",
      ]);

      // Bold-wrapped inline labels (colon outside bold AND colon inside bold)
      const boldInline = [
        "**目标**：实现幂等",
        "**验收标准**：",
        "1、第一条验收",
        "2. 第二条验收",
        "**非目标：** 不改老报表",
        "__约束条件__：严禁锁全表",
      ].join("\n");
      const t3 = await normalizeTicketInput(boldInline, tmp);
      assert.equal(t3.goal, "实现幂等");
      assert.deepEqual(t3.acceptanceCriteria, ["第一条验收", "第二条验收"]);
      assert.deepEqual(t3.nonGoals, ["不改老报表"]);
      assert.deepEqual(t3.constraints, ["严禁锁全表"]);

      // Plain label with bold VALUE must NOT eat the bold syntax from the value
      const boldValue = "目标：**实现幂等**\n验收标准：\n- 单测通过";
      const t4 = await normalizeTicketInput(boldValue, tmp);
      assert.equal(t4.goal, "**实现幂等**");
      assert.deepEqual(t4.acceptanceCriteria, ["单测通过"]);

      // Multi-level numbered headings (## 1.2, ## 1.2.3, ## 2.1)
      const multiLevel = [
        "# 修复导出",
        "## 1.2 目标",
        "修复中文导出乱码",
        "## 1.2.3 验收标准",
        "- CSV 带 BOM",
        "## 2.1 非目标",
        "- 不改旧接口",
      ].join("\n");
      const t5 = await normalizeTicketInput(multiLevel, tmp);
      assert.equal(t5.goal, "修复中文导出乱码");
      assert.deepEqual(t5.acceptanceCriteria, ["CSV 带 BOM"]);
      assert.deepEqual(t5.nonGoals, ["不改旧接口"]);

      // Bilingual bold & plain inline labels (parenthetical AND slash)
      const bilingualInlineBold = [
        "**目标 (Goal)**：实现幂等",
        "**验收标准 (Acceptance Criteria)**：",
        "- 并发只落库一笔",
        "**约束条件 / Constraints**：",
        "- 不锁全表",
        "**风险提示 (Risk Hints):** 并发竞态",
      ].join("\n");
      const t6 = await normalizeTicketInput(bilingualInlineBold, tmp);
      assert.equal(t6.goal, "实现幂等");
      assert.deepEqual(t6.acceptanceCriteria, ["并发只落库一笔"]);
      assert.deepEqual(t6.constraints, ["不锁全表"]);
      assert.ok(t6.riskHints.includes("并发竞态"));

      const bilingualInlinePlain = [
        "目标 (Goal)：实现幂等",
        "验收标准 (Acceptance Criteria)：",
        "- 校验返回 409",
        "约束条件 / Constraints：",
        "- 保持接口向后兼容",
      ].join("\n");
      const t7 = await normalizeTicketInput(bilingualInlinePlain, tmp);
      assert.equal(t7.goal, "实现幂等");
      assert.deepEqual(t7.acceptanceCriteria, ["校验返回 409"]);
      assert.deepEqual(t7.constraints, ["保持接口向后兼容"]);

      // Linear-time O(N) ReDoS regression guard for inline labels, heading hashes, parens, underscores & slashes
      const redosInputs = [
        `目标/${" ".repeat(40000)}a`,
        `**目标/${" ".repeat(40000)}a`,
        `## a${" ".repeat(40000)}b`,
        `## a${" ".repeat(40000)}#a`,
        `## ${"(".repeat(40000)}a`,
        `## a${"_".repeat(40000)}b`,
      ];
      const start = Date.now();
      for (const payload of redosInputs) {
        const res = await normalizeTicketInput(payload, tmp);
        assert.equal(validateTicketEnvelope(res).ok, true);
      }
      const elapsedMs = Date.now() - start;
      assert.ok(elapsedMs < 500, `Heading and inline label parsing must remain O(N) (took ${elapsedMs}ms)`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps year lists and numeric enumerations intact in goal while preserving digit-leading Chinese numbered AC items", async () => {
    const tmp = makeTempDir("agy-tf-p23-years-");
    try {
      const yearText = "修复订单统计\n2026、2027 年历史订单数据需要重新汇总";
      const tYear = await normalizeTicketInput(yearText, tmp);
      assert.ok(
        tYear.goal.includes("2026、2027 年历史订单数据需要重新汇总"),
        `Expected year sentence to remain intact in goal, got: ${tYear.goal}`,
      );
      assert.equal(
        tYear.acceptanceCriteria.some((ac) => ac.includes("2027 年历史订单数据")),
        false,
        `Year list must not be mangled into fake AC: ${JSON.stringify(tYear.acceptanceCriteria)}`,
      );

      const windowText = "调整营业窗口\n1、2 号窗口暂停受理线下退单\n3、4 月份账单需要重算\n1、3、5 日定时巡检";
      const tWindow = await normalizeTicketInput(windowText, tmp);
      assert.ok(tWindow.goal.includes("1、2 号窗口暂停受理线下退单"));
      assert.ok(tWindow.goal.includes("3、4 月份账单需要重算"));
      assert.ok(tWindow.goal.includes("1、3、5 日定时巡检"));
      assert.equal(
        tWindow.acceptanceCriteria.some((ac) => ac.includes("2 号窗口") || ac.includes("4 月份")),
        false,
      );

      // Real Chinese 、-numbered list items starting with digits (200ms, 409, 100%, 30 天) MUST NOT be dropped
      const digitLeadingAc = [
        "# 订单超时优化",
        "## 验收标准",
        "1、相同幂等键返回原订单",
        "2、200ms 内完成响应",
        "3、409 状态码正确透传",
        "4、100% 单元测试覆盖",
        "5、30 天内支持幂等重查",
      ].join("\n");
      const tDigitAc = await normalizeTicketInput(digitLeadingAc, tmp);
      assert.deepEqual(tDigitAc.acceptanceCriteria, [
        "相同幂等键返回原订单",
        "200ms 内完成响应",
        "409 状态码正确透传",
        "100% 单元测试覆盖",
        "30 天内支持幂等重查",
      ]);

      const validList = "导出需求\n1、第一条验收\n2、200ms 超时控制\n12、第十二条验收";
      const tList = await normalizeTicketInput(validList, tmp);
      assert.deepEqual(tList.acceptanceCriteria, ["第一条验收", "200ms 超时控制", "第十二条验收"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TK-03 P2-4a: MarkdownFileIntakeAdapter numeric YAML id & H1 explicit ticket ID", () => {
  it("extracts numeric YAML frontmatter id, falls back to H1 explicit ID before fileStem, and skips tech standards in H1", async () => {
    const tmp = makeTempDir("agy-tf-p24a-");
    try {
      const ticketsDir = path.join(tmp, "tickets");
      fs.mkdirSync(ticketsDir, { recursive: true });

      // 1. Numeric YAML frontmatter id: 1042
      const numFile = path.join(ticketsDir, "numeric-id.md");
      fs.writeFileSync(
        numFile,
        [
          "---",
          "id: 1042",
          "title: 数字工单号测试",
          "---",
          "## 目标",
          "支持数字型 YAML id 解析。",
          "## 验收标准",
          "- 解析为字符串 1042",
        ].join("\n"),
        "utf8",
      );
      const tNum = await normalizeTicketInput("./tickets/numeric-id.md", tmp);
      assert.equal(tNum.id, "1042");
      assert.equal(validateTicketEnvelope(tNum).ok, true);

      // 2. Chinese filename with explicit H1 ticket ID
      const zhFile = path.join(ticketsDir, "订单超卖修复.md");
      fs.writeFileSync(
        zhFile,
        [
          "# T-2026-009 修复订单超卖",
          "",
          "## 1. 目标",
          "高并发扣减库存改为原子更新。",
          "",
          "## 2. 验收标准",
          "1、并发 100 请求下库存不会减为负数",
        ].join("\n"),
        "utf8",
      );
      const tZh = await normalizeTicketInput("./tickets/订单超卖修复.md", tmp);
      assert.equal(tZh.id, "T-2026-009");
      assert.equal(tZh.title, "T-2026-009 修复订单超卖");
      assert.deepEqual(tZh.acceptanceCriteria, ["并发 100 请求下库存不会减为负数"]);
      assert.equal(validateTicketEnvelope(tZh).ok, true);

      // 3. Frontmatter id takes priority over H1 explicit ID
      const fmPriorityFile = path.join(ticketsDir, "fm-priority.md");
      fs.writeFileSync(
        fmPriorityFile,
        [
          "---",
          "id: 2048",
          "---",
          "# T-2026-999 Should not override frontmatter",
          "## Acceptance Criteria",
          "- Frontmatter wins",
        ].join("\n"),
        "utf8",
      );
      const tPriority = await normalizeTicketInput("./tickets/fm-priority.md", tmp);
      assert.equal(tPriority.id, "2048");

      // 4. H1 containing UTF-8 must NOT become ticket ID; falls back to fileStem
      const utf8File = path.join(ticketsDir, "export-csv.md");
      fs.writeFileSync(
        utf8File,
        [
          "# 支持 UTF-8 文件名导出",
          "## 验收标准",
          "1. CSV 带 BOM",
        ].join("\n"),
        "utf8",
      );
      const tUtf8 = await normalizeTicketInput("./tickets/export-csv.md", tmp);
      assert.equal(tUtf8.id, "export-csv");

      // 5. Numeric YAML frontmatter id: 0 boundary
      const zeroFile = path.join(ticketsDir, "zero-id.md");
      fs.writeFileSync(
        zeroFile,
        ["---", "id: 0", "title: 零号工单", "---", "## 验收标准", "- 正常解析为字符串 0"].join("\n"),
        "utf8",
      );
      const tZero = await normalizeTicketInput("./tickets/zero-id.md", tmp);
      assert.equal(tZero.id, "0");
      assert.equal(validateTicketEnvelope(tZero).ok, true);

      // 6. H1 prose containing "用户 ID: SHA-256" must NOT override fileStem
      const proseIdFile = path.join(ticketsDir, "T-100.md");
      fs.writeFileSync(
        proseIdFile,
        ["# 修复用户 ID: SHA-256 脱敏逻辑", "## 验收标准", "- 脱敏字段不可逆"].join("\n"),
        "utf8",
      );
      const tProseId = await normalizeTicketInput("./tickets/T-100.md", tmp);
      assert.equal(tProseId.id, "T-100");

      // 7. Chinese filename with no frontmatter id and no H1 ticket ID falls back cleanly to fileStem
      const fallbackFile = path.join(ticketsDir, "纯中文工单.md");
      fs.writeFileSync(
        fallbackFile,
        [
          "# 纯中文标题无编号",
          "## 验收标准",
          "- 正常解析",
        ].join("\n"),
        "utf8",
      );
      const tFallback = await normalizeTicketInput("./tickets/纯中文工单.md", tmp);
      assert.equal(tFallback.id, "纯中文工单");
      assert.equal(validateTicketEnvelope(tFallback).ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
