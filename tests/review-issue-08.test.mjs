import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyArbiterResolutions,
  buildResidualRiskMemo,
  filterEvidenceBackedFindings,
  formatResidualRiskMarkdown,
  mergeAndDeduplicateFindings,
} from "../core/arbiter.mjs";
import { dispatchToolCall } from "../mcp/server.mjs";
import { dispatchBridgeCommand } from "../scripts/ticket-flow-cli.mjs";

function makeConcreteFinding(overrides = {}) {
  return {
    id: "RV-1",
    severity: "P0",
    category: "correctness",
    title: "除零返回错误",
    location: "src/types.ts:1",
    evidence: "除数为零未拦截",
    attackPathOrRepro: "div(1,0) 返回 Infinity，验收要求返回 null",
    blastRadius: "零除法结果错误",
    minimalFix: "在除法前处理 b === 0",
    verification: "断言 div(1,0) === null",
    ...overrides,
  };
}

describe("Issue 08: holistic evidence specificity & BLOCK verdict conflict handling", () => {
  it("accepts concrete short Chinese & English P0 findings backed by location and repro/verification", () => {
    const report = {
      source: "reviewer",
      verdict: "BLOCK",
      findings: [
        // Exact repro from review_ticket_flow.py test_short_chinese_block (7 CJK chars)
        makeConcreteFinding(),
        // Short Chinese technical statement without English identifiers (7 CJK chars)
        makeConcreteFinding({
          id: "RV-2",
          title: "订单金额未拦截负数",
          location: "src/order.ts:25",
          evidence: "订单金额可为负",
          attackPathOrRepro: "提交金额 -100 下单成功并直接增加账户余额",
          verification: "单元测试断言负数金额返回 400",
        }),
        // Short Chinese with concrete anchor (5 CJK chars)
        makeConcreteFinding({
          id: "RV-3",
          title: "并发扣款未加锁",
          location: "src/pay.ts:18",
          evidence: "未加事务锁",
          attackPathOrRepro: "并发发起两次 POST /pay 导致余额扣成负数",
          verification: "并发单测断言仅成功一次",
        }),
        // Short English with concrete proof anchor (9 chars)
        makeConcreteFinding({
          id: "RV-4",
          title: "Division by zero returns Infinity",
          location: "src/div.ts:1",
          evidence: "returns 0",
          attackPathOrRepro: "div(1, 0) returns 0 instead of null",
          verification: "assert div(1, 0) === null",
        }),
        // Short English with status code proof anchor (6 chars)
        makeConcreteFinding({
          id: "RV-5",
          category: "security",
          title: "Admin route skips auth",
          location: "src/admin.ts:12",
          evidence: "no 401",
          attackPathOrRepro: "GET /admin without JWT returns 200",
          verification: "assert unauthenticated request returns 401",
        }),
      ],
    };

    const filtered = filterEvidenceBackedFindings(report);
    assert.equal(filtered.rejected.length, 0, `Unexpected rejections: ${JSON.stringify(filtered.rejected)}`);
    assert.equal(filtered.accepted.length, 5);

    const merged = mergeAndDeduplicateFindings(report, null);
    assert.equal(merged.p0.length, 5);
    assert.equal(merged.rejectedCount, 0);
    assert.deepEqual(merged.rejectedFindings, []);
    assert.deepEqual(merged.verdictConflicts, []);
  });

  it("still rejects short vague FUD, placeholders, bare words, and short claims lacking repro/verification", () => {
    const vagueCases = [
      ["FUD-ZH", "有问题"],
      ["FUD-TOO-SHORT", "too short"],
      ["FUD-LOOKS-BAD", "looks bad"],
      ["FUD-BUG", "bug"],
      ["FUD-BAD", "bad"],
      ["FUD-BARE-WORD", "missing"],
      ["FUD-EMPTY", ""],
      ["FUD-SPEC-SHORT", "可能出错"],
      ["FUD-SPEC-EN", "maybe bad"],
    ];

    const report = {
      source: "reviewer",
      verdict: "BLOCK",
      findings: [
        ...vagueCases.map(([id, evidence]) =>
          makeConcreteFinding({
            id,
            evidence,
          }),
        ),
        // Short Chinese evidence WITHOUT concrete repro or verification must still be rejected
        makeConcreteFinding({
          id: "FUD-NO-SUPPORT",
          evidence: "除数为零未拦截",
          attackPathOrRepro: "无",
          verification: "无",
        }),
        // Speculative hedging (>= 10 chars) without anchor in evidence must STILL be rejected
        // even when verification mentions concrete test assertion
        makeConcreteFinding({
          id: "FUD-SPEC-LONG",
          evidence: "这里可能存在并发问题，建议考虑优化一下",
          verification: "断言 div(1,0) === null",
        }),
      ],
    };

    const merged = mergeAndDeduplicateFindings(report, null);
    assert.equal(merged.p0.length, 0, `Expected all vague cases rejected, got: ${JSON.stringify(merged.p0)}`);
    assert.equal(merged.rejectedCount, report.findings.length);
    assert.equal(merged.rejectedFindings.length, report.findings.length);

    for (const rf of merged.rejectedFindings) {
      assert.equal(rf.source, "reviewer");
      assert.ok(rf.id.length > 0);
      assert.ok(typeof rf.reason === "string" && rf.reason.length > 0);
    }

    assert.equal(merged.verdictConflicts.length, 1);
    assert.equal(merged.verdictConflicts[0].source, "reviewer");
    assert.equal(merged.verdictConflicts[0].verdict, "BLOCK");
    assert.equal(merged.verdictConflicts[0].acceptedP0Count, 0);
    assert.equal(merged.verdictConflicts[0].rejectedP0Count, report.findings.length);
    assert.ok(merged.verdictConflicts[0].reasons.length >= 1);
    assert.equal(merged.verdictConflicts[0].rejectedFindings.length, report.findings.length);
  });

  it("detects BLOCK vs 0-P0 conflicts across arbiter, CLI bridge, MCP tool, and ResidualRiskDecisionMemo", async () => {
    const vagueBlockReviewer = {
      source: "reviewer",
      verdict: "BLOCK",
      findings: [
        {
          id: "RV-VAGUE-1",
          severity: "P0",
          category: "correctness",
          title: "Suspicious handler",
          location: "unknown",
          evidence: "looks bad",
          attackPathOrRepro: "n/a",
          blastRadius: "unknown",
          minimalFix: "fix it",
          verification: "test",
        },
      ],
    };
    const emptyBlockRedteam = {
      source: "redteam",
      verdict: "BLOCK",
      findings: [],
    };

    const merged = mergeAndDeduplicateFindings(vagueBlockReviewer, emptyBlockRedteam);
    assert.equal(merged.p0.length, 0);
    assert.equal(merged.rejectedCount, 1);
    assert.equal(merged.rejectedFindings.length, 1);
    assert.equal(merged.rejectedFindings[0].id, "RV-VAGUE-1");
    assert.match(merged.rejectedFindings[0].reason, /Location 'unknown' is empty or too vague/);
    assert.equal(merged.verdictConflicts.length, 2);
    assert.deepEqual(
      merged.verdictConflicts.map((c) => c.source),
      ["reviewer", "redteam"],
    );
    assert.ok(merged.fixBriefMarkdown.includes("Verdict conflict:"));

    const applied = applyArbiterResolutions(merged, []);
    assert.equal(applied.rejectedFindings.length, 1);
    assert.equal(applied.verdictConflicts.length, 2);

    // ResidualRiskDecisionMemo preserves rejection reasons while strictly keeping schema keys
    const ticket = { id: "T-ISS08", acceptanceCriteria: ["除数为零时返回 null"] };
    const memo = buildResidualRiskMemo({
      ticket,
      missionId: "m-iss08",
      stopReason: "unresolved_dispute",
      roundsExecuted: 0,
      unresolvedP0s: [],
      errorDetail: merged.verdictConflicts.map((c) => c.summary).join(" | "),
      verdictConflicts: merged.verdictConflicts,
    });
    assert.deepEqual(
      Object.keys(memo).sort(),
      [
        "humanOptions",
        "missionId",
        "roundsExecuted",
        "stopReason",
        "ticketId",
        "unresolvedFindings",
        "verifiedCriteria",
      ],
    );
    assert.equal(memo.unresolvedFindings.length, 2);
    assert.equal(memo.unresolvedFindings[0].id, "RV-VAGUE-1");
    assert.match(
      memo.unresolvedFindings[0].reasonUnresolved,
      /Location 'unknown' is empty or too vague/,
    );
    assert.equal(memo.verifiedCriteria[0].status, "unverified");
    assert.ok(formatResidualRiskMarkdown(memo).includes("RV-VAGUE-1"));

    // CLI bridge parity
    const bridgeRes = await dispatchBridgeCommand("_bridge_arbiter_findings", {
      reviewerReport: vagueBlockReviewer,
      redteamReport: null,
      ticket,
      missionId: "m-bridge-08",
      stopReason: "unresolved_dispute",
      roundsExecuted: 0,
    });
    assert.equal(bridgeRes.rejectedFindings.length, 1);
    assert.equal(bridgeRes.verdictConflicts.length, 1);
    assert.equal(bridgeRes.residualRiskMemo.unresolvedFindings[0].id, "RV-VAGUE-1");
    assert.match(
      bridgeRes.residualRiskMemo.unresolvedFindings[0].reasonUnresolved,
      /Location 'unknown' is empty or too vague/,
    );

    // MCP flow_arbiter_findings parity
    const mcpRes = await dispatchToolCall(
      "flow_arbiter_findings",
      {
        reviewerReport: vagueBlockReviewer,
        redteamReport: null,
        ticket,
        missionId: "m-mcp-08",
        stopReason: "unresolved_dispute",
        roundsExecuted: 0,
      },
      { mode: "ro" },
    );
    assert.equal(mcpRes.needsFix, false);
    assert.equal(mcpRes.needsHumanEscalation, true);
    assert.equal(mcpRes.rejectedFindings.length, 1);
    assert.equal(mcpRes.verdictConflicts.length, 1);
    assert.equal(mcpRes.residualRiskMemo.unresolvedFindings[0].id, "RV-VAGUE-1");
  });

  it("stays linear-time on pathological long location & short evidence inputs", () => {
    const start = Date.now();
    const res = filterEvidenceBackedFindings({
      source: "reviewer",
      verdict: "BLOCK",
      findings: [
        makeConcreteFinding({
          id: "REDOS-LOC-DOTS",
          location: `a${".".repeat(50000)}b`,
          evidence: "除数为零未拦截",
        }),
        makeConcreteFinding({
          id: "REDOS-LOC-SPACES",
          location: `a${" ".repeat(50000)}b`,
          evidence: "too short",
        }),
      ],
    });
    const elapsedMs = Date.now() - start;
    assert.equal(res.rejected.length, 2);
    assert.ok(elapsedMs < 500, `Holistic evidence checks must stay linear-time (took ${elapsedMs}ms)`);
  });
});
