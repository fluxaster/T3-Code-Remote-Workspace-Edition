import * as fs from "node:fs";
import * as path from "node:path";
import {
  codexCheckpoint,
  type CodexBaselineReview,
  type CodexCheckpoints,
  type QuotaLedgerFile,
} from "./quotaLedgerFormat.ts";

type Projection = { checkpoints: CodexCheckpoints; review?: CodexBaselineReview };

function inspect(text: string): Projection {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { checkpoints: {}, review: { affected: "unknown" } };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { checkpoints: {}, review: { affected: "unknown" } };
  }
  const checkpoints: CodexCheckpoints = {};
  const invalid: string[] = [];
  let unknown = false;
  for (const [key, value] of Object.entries(raw)) {
    const row = codexCheckpoint(key, value);
    if (!/^codex:[^:]+:.+$/.test(key)) unknown = true;
    else if (row && row.total >= row.input + row.output && row.cached <= row.input)
      checkpoints[key] = row;
    else invalid.push(key);
  }
  if (!unknown && !invalid.length) return { checkpoints };
  return { checkpoints, review: { affected: unknown ? "unknown" : invalid } };
}

/** Old installations used an independent projection. Never downgrade a
 * committed ledger or overwrite unreadable material with an empty export. */
export class LegacyCodexBaselines {
  private readonly file: string;
  private exported?: fs.Stats;

  constructor(directory: string) {
    this.file = path.join(directory, "codex-usage-baselines.json");
  }

  private read(): Projection | undefined {
    try {
      return inspect(fs.readFileSync(this.file, "utf8"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (!code) throw error;
      console.warn("[quota] Cannot read Codex compatibility data", code);
      return { checkpoints: {}, review: { affected: "unknown" } };
    }
  }

  migrate(ledger: QuotaLedgerFile): boolean {
    if (ledger.codexBaselines !== undefined) return false;
    const legacy = this.read();
    if (!legacy) return false;
    ledger.codexBaselines = legacy.checkpoints;
    if (legacy.review) {
      ledger.codexBaselineReview = legacy.review;
      console.warn(
        "[quota] Isolated damaged Codex compatibility data, pending review",
        reviewCount(ledger),
      );
    }
    return true;
  }

  export(ledger: QuotaLedgerFile, write: (file: string, content: string) => void): void {
    if (!ledger.codexBaselines || ledger.codexBaselineReview) return;
    const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
    const prior = this.exported;
    if (
      stat &&
      (!prior ||
        stat.ino !== prior.ino ||
        stat.ctimeMs !== prior.ctimeMs ||
        stat.mtimeMs !== prior.mtimeMs ||
        stat.size !== prior.size)
    ) {
      if (!stat.isFile() || this.read()?.review) return;
    }
    write(this.file, JSON.stringify(ledger.codexBaselines));
    this.exported = fs.lstatSync(this.file);
  }
}

export function reviewCount(ledger: QuotaLedgerFile): number {
  const review = ledger.codexBaselineReview;
  if (!review || review.acknowledged) return 0;
  return review.affected === "unknown" ? 1 : review.affected.length;
}

export function codexBaselineStatus(
  ledger: QuotaLedgerFile,
  key: string,
): "pending" | "cold" | "ready" {
  const review = ledger.codexBaselineReview;
  if (!review) return "ready";
  if (ledger.codexBaselines?.[key] && !review.staged?.some((row) => row.key === key && row.last))
    return "ready";
  if (key && review.affected !== "unknown" && !review.affected.includes(key)) return "ready";
  return review.acknowledged ? "cold" : "pending";
}
