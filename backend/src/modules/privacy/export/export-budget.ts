/**
 * W3.51 (`BA-privacy-08`): one budget for the whole data-subject export.
 *
 * Before this, only attachment bytes had a cap. Every structured category was
 * loaded in full — several complete collections at once, then serialised to
 * JSON strings and handed to JSZip — so a subject with a long history could ask
 * the worker to materialise arbitrary amounts of memory. The limits were real
 * for attachments and imaginary everywhere else.
 *
 * The budget is deliberately small and boring: it admits rows one at a time,
 * counts the bytes those rows will occupy in the archive and stops when the
 * export would grow past a limit or take too long. Whoever runs out first wins;
 * the category that hit it is recorded, and the manifest says so.
 */
export type ExportBudgetReason = "row_budget" | "byte_budget" | "time_budget";

export type ExportBudgetLimits = {
  /** Rows across every category (attachments are counted separately by size). */
  readonly maxRows: number;
  /** Bytes of structured content (JSON, CSV, README), before compression. */
  readonly maxBytes: number;
  /** Wall-clock budget for the whole build. */
  readonly maxDurationMs: number;
};

export type ExportCategoryTruncation = {
  readonly category: string;
  /** Rows of this category that made it into the archive. */
  readonly included: number;
  readonly reason: ExportBudgetReason;
};

export type ExportNotBuilt = {
  readonly category: string;
  readonly reason: ExportBudgetReason;
};

export type ExportBudgetSnapshot = {
  readonly rows: number;
  readonly bytes: number;
  readonly elapsedMs: number;
  readonly exhausted: boolean;
};

export class ExportBudget {
  private rows = 0;
  private bytes = 0;
  private readonly startedAt: number;
  private readonly perCategory = new Map<string, number>();
  private readonly truncated = new Map<string, ExportCategoryTruncation>();
  private readonly skipped: ExportNotBuilt[] = [];
  private hit: ExportBudgetReason | null = null;

  constructor(
    private readonly limits: ExportBudgetLimits,
    private readonly clock: () => number = () => Date.now(),
  ) {
    this.startedAt = this.clock();
  }

  /**
   * Reserve room for one row of `bytes`. `false` means the row is not admitted
   * and the caller must stop reading that category: the limit is global, so
   * every later row would be refused for the same reason.
   */
  admit(category: string, bytes: number): boolean {
    const reason = this.reasonFor(bytes);
    if (reason !== null) {
      this.refuse(category, reason);
      return false;
    }
    this.rows += 1;
    this.bytes += bytes;
    this.perCategory.set(category, (this.perCategory.get(category) ?? 0) + 1);
    return true;
  }

  /** True once any limit is reached — callers use it to skip further queries. */
  get exhausted(): boolean {
    return this.reasonFor(0) !== null;
  }

  /** The clock is the only limit that moves on its own; check it between batches. */
  expired(): boolean {
    return this.clock() - this.startedAt >= this.limits.maxDurationMs;
  }

  /**
   * Called when a category stops because the budget is gone: it is either cut
   * after some rows (a truncation) or never started (not built). The caller does
   * not have to know which — this decides from what was already admitted.
   */
  skip(category: string): void {
    const reason = this.reasonFor(0);
    if (reason === null) return;
    this.refuse(category, reason);
  }

  /** Categories with at least one admitted row that still lost data. */
  truncations(): ExportCategoryTruncation[] {
    return [...this.truncated.values()];
  }

  /** Categories that never started because the budget was already gone. */
  notBuilt(): ExportNotBuilt[] {
    return [...this.skipped];
  }

  snapshot(): ExportBudgetSnapshot {
    return {
      rows: this.rows,
      bytes: this.bytes,
      elapsedMs: this.clock() - this.startedAt,
      exhausted: this.exhausted,
    };
  }

  get limitsInForce(): ExportBudgetLimits {
    return this.limits;
  }

  private reasonFor(nextBytes: number): ExportBudgetReason | null {
    if (this.hit !== null) return this.hit;
    if (this.rows + 1 > this.limits.maxRows) {
      this.hit = "row_budget";
      return this.hit;
    }
    if (this.bytes + nextBytes > this.limits.maxBytes) {
      this.hit = "byte_budget";
      return this.hit;
    }
    if (this.expired()) {
      this.hit = "time_budget";
      return this.hit;
    }
    return null;
  }

  private refuse(category: string, reason: ExportBudgetReason): void {
    const included = this.perCategory.get(category) ?? 0;
    if (included === 0) {
      if (!this.skipped.some((item) => item.category === category)) {
        this.skipped.push({ category, reason });
      }
      return;
    }
    if (!this.truncated.has(category)) {
      this.truncated.set(category, { category, included, reason });
    }
  }
}
