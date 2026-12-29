import fs from "node:fs";
import path from "node:path";
import {
  parseBillingReceipts,
  type BillingReceipt,
  type QuotaLedgerFile,
} from "./quotaLedgerFormat.ts";

export const BILLING_PAGE_SIZE = 1024;
type Page = Record<string, BillingReceipt>;

/** The ledger owns the page count and current receipts. Sealed pages contain
 * only previously committed turns. A crash before the ledger advances leaves
 * an unreferenced page that can safely be replaced by the next attempt. */
export class BillingReceipts {
  private readonly directory: string;
  private readonly pageById = new Map<string, number>();
  private cached?: { number: number; records: Page };

  constructor(dataDir: string, ledger: QuotaLedgerFile) {
    this.directory = path.join(dataDir, "quota-ledger.receipts");
    for (let number = 1; number <= (ledger.receiptPages ?? 0); number++) {
      const records = this.read(number);
      for (const id of Object.keys(records)) {
        if (
          this.pageById.has(id) ||
          (ledger.settledTurns && Object.hasOwn(ledger.settledTurns, id))
        ) {
          throw new Error("Duplicate billing receipt in quota ledger");
        }
        this.pageById.set(id, number);
      }
    }
  }

  private file(number: number): string {
    return path.join(this.directory, number + ".json");
  }

  private read(number: number): Page {
    const data = JSON.parse(fs.readFileSync(this.file(number), "utf8"));
    if (data?.version !== 1 || data.number !== number)
      throw new Error("Invalid billing receipt page");
    const records = parseBillingReceipts(data.records);
    if (Object.keys(records).length < BILLING_PAGE_SIZE)
      throw new Error("Incomplete billing receipt page");
    return records;
  }

  has(id: string): boolean {
    return this.pageById.has(id);
  }

  get(id: string): BillingReceipt | undefined {
    const number = this.pageById.get(id);
    if (number === undefined) return;
    if (this.cached?.number !== number) this.cached = { number, records: this.read(number) };
    if (!Object.hasOwn(this.cached.records, id))
      throw new Error("Missing archived billing receipt");
    return this.cached.records[id];
  }

  /** Called on the serial journal writer immediately before publication.
   * Keep the old ledger and the lookup index unchanged if either write fails. */
  seal(
    current: QuotaLedgerFile,
    next: QuotaLedgerFile,
    write: (file: string, content: string) => void,
  ): (() => void) | undefined {
    const records = current.settledTurns;
    if (!records || !next.settledTurns || records === next.settledTurns) return;
    const ids = Object.keys(records);
    if (ids.length < BILLING_PAGE_SIZE) return;
    const number = (current.receiptPages ?? 0) + 1;
    write(this.file(number), JSON.stringify({ version: 1, number, records }));
    next.receiptPages = number;
    for (const id of ids) delete next.settledTurns[id];
    return () => {
      for (const id of ids) this.pageById.set(id, number);
      this.cached = { number, records };
    };
  }
}
