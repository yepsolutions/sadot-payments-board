export const CONTRACTUAL_PAYMENTS = {
  boardId: "5092167973",
  items: {
    /** Contract link column - links to the same contract as Actual Payments */
    contractLink: "board_relation_mm0tcdy3",
    /** Contractual due date (e.g. display / sorting) */
    contractualDueDate: "date_mm0t3zcj",
    /** Index-linked status: "V" = index-linked, "X" = not index-linked (indexation always 0) */
    indexLinkedStatus: "color_mm11deyr",
    /** Interest-charge status: "V" = late days/interest as usual, "X" = no interest charge for this item */
    interestChargeStatus: "color_mm2chzyh",
    /** דירה | רישום זכויות — receipts only clear lines with the same category */
    paymentCategory: "color_mm2b2889",
    /**
     * HISTORICAL FALLBACK ONLY (to be deleted): the old stored net principal (קרן לפני מע"מ).
     * Read solely for existing lines that have NO VAT rate configured (`vatPercent` blank); a line with a
     * configured rate always derives its principal from the input amount. Remove this entry, and its single
     * consumer `resolveContractualAmounts`, once every line has a VAT rate (see the migration plan).
     */
    legacyPrincipalBeforeVat: "numeric_mm2bhrm1",
    /** קרן כולל מע"מ — gross principal. Which column is the user input is decided in `VAT_BOARDS`. */
    principalIncludingVat: "numeric_mm0tv8dx",
    /** % מע"מ of the contractual line — used only to derive the original principal (never for settlement VAT) */
    vatPercent: "numeric_mma1q64q",
    /** Payment completion status: הושלם | חלקי (unchanged when no actual payment applied) */
    paymentStatus: "color_mm0tdgw4",
  } as const,
  subitems: {
    boardId: "5092168551",
    name: "name",
    actualPaymentName: "text_mm1jy3x7",
    /** Actual payment item ID (same as Actual Payments board pulse/item id) */
    actualPaymentItemId: "text_mm1y3p6f",
    /** When one receipt spans multiple contractual payments, all related subitems get label "כן" */
    splitPaymentIndicator: "color_mm1y2mwy",
    /** Original actual payment total (numeric_mm0tyhpc); not split across subitems */
    originalActualReceiptTotal: "numeric_mm1z9zy4",
    /** Split pre-VAT payment allocated to this subitem (interest + indexation + principal) */
    actualReceipt: "numeric_mm1bp0ht",
    /** Split payment after VAT for presentation only: actualReceipt × (1 + vatPercent) */
    splitPaymentAfterVat: "numeric_mm2dhfrf",
    remainingInterestBeforePayment: "numeric_mm1fws8v",
    remainingIndexationBeforePayment: "numeric_mm1f31qx",
    remainingPrincipalBeforePayment: "numeric_mm1fx9bf",
    interest: "numeric_mm1bkqds",
    indexLinkage: "numeric_mm19panw",
    principal: "formula_mm1bwstj",
    remainingInterest: "numeric_mm1cdy74",
    remainingIndexLinkage: "numeric_mm1cf2ws",
    remainingPrincipal: "numeric_mm1cz0x0",
    /** Amount of principal paid in this payment */
    principalPayment: "numeric_mm1srrt5",
    /** Days from contractual due (after grace) used for interest accrual — matches interest formula */
    interestLateDays: "numeric_mm1snkkb",
    /** Index change (current / previous − 1) × 100 — previous = contract base or prior payment index */
    indexChangePercent: "numeric_mm1sy5px",
    /** מדד עדכני — index value for the payment date (CBS) */
    currentIndexValue: "numeric_mm2b6jvk",
    /** תקופת מדד עדכני — actual CBS index period (MM-YYYY) behind currentIndexValue (text) */
    currentIndexPeriod: "text_mma1dp0r",
    /** מדד בסיס — index used as denominator in indexation (contract base or prior payment date index) */
    indexationBaseIndex: "numeric_mm2b58jt",
    /** Same category as source actual payment (דירה | רישום זכויות) */
    paymentCategory: "color_mm2br0yj",
    /** % מע"מ — copied from Actual Payments (numeric_mm2bnnc8) */
    vatPercent: "numeric_mm2bkbnx",
    /** יתרת תשלום אחרי מע"מ — (interest + indexation + principal paid this line) × (1 + VAT) */
    remainingPaymentAfterVat: "numeric_mm2b5r02",
    /** Overpayment incl. VAT — informational only, write-only; never read by settlement or PDF */
    overpaymentAfterVat: "numeric_mma01yxr",
  } as const,
} as const;

/** Contracts board - for interest rate and base index */
export const CONTRACTS_BOARD = {
  boardId: "5092167972",
  columns: {
    interestRatePercent: "numeric_mm1fn125",
    baseIndex: "numeric_mm1f17hf",
    /** Date used to fetch the base index from CBS (before/after 15th rules). Overrides baseIndex when set. */
    baseIndexDate: "date_mm1js4d4",
    /**
     * Resolved base index used for customer indexation, persisted by the first successful indexed settlement.
     * When valid it is used as-is (no CBS lookup); never overwritten automatically. Clear it to force re-resolution.
     */
    resolvedBaseIndex: "numeric_mma0ssdh",
  } as const,
} as const;

/** Contracts board that triggers the PDF statement webhook */
export const PDF_CONTRACTS_BOARD = {
  boardId: "5092167972",
  columns: {
    name: "name",
    project: "formula_mm112ey7",
    signingDate: "lookup_mm3r7rzz",
    apartmentRelation: "board_relation_mm0trn2a",
    totalContractAmount: "lookup_mm0tebx0",
    contractNumber: "text_mm11ggqh",
    /** PDF generation status: סיים | נכשל */
    pdfGenerationStatus: "color_mm58z2g3",
    /** Generated payment statement PDF */
    pdfDocument: "file_mm588g4m",
  } as const,
} as const;

/** Apartments board - linked from contract for building info */
export const APARTMENTS_BOARD = {
  boardId: "5092167970",
  columns: {
    buildingRelation: "board_relation_mm0t95bg",
    /** Original apartment price (lookup from related source) */
    originalApartmentPrice: "lookup_mm0tttye",
  } as const,
} as const;

/** Extra contractual payment columns used by the PDF statement */

export const ACTUAL_PAYMENTS = {
  boardId: "5092169396",
  columns: {
    name: "name",
    /** Item ID on the pulse (mirrors the id used when creating subitem links) */
    pulseId: "pulse_id_mm1ygfs7",
    /** Receipt amount including VAT (gross). Which column is the user input is decided in `VAT_BOARDS`. */
    receiptAmount: "numeric_mm0tyhpc",
    document: "file_mm0tcpmv",
    receiptType: "dropdown_mm0tv7z7",
    receiptDate: "date_mm0tny6b",
    /** When set, replaces receipt date for index period, interest, and subitem date (allocation treats payment as of this date). */
    indexPaymentDate: "date_mm2bcmy6",
    notes: "text_mm0tyq8q",
    contracts: "board_relation_mm0t5e32",
    contractId: "text_mm18ghg5",
    receiptClearanceStatus: "color_mm14hrv2",
    amountForInterest: "numeric_mm1421wt",
    amountForIndexLinkage: "numeric_mm14ep9e",
    amountForPrincipal: "numeric_mm14bdn5",
    /** דירה | רישום זכויות — which contractual stream this receipt pays */
    paymentCategory: "color_mm2b4z50",
    /** % מע"מ — VAT rate; mirrored on contractual subitems (numeric_mm2bkbnx) */
    vatPercent: "numeric_mm2bnnc8",
  } as const,
} as const;

export type ContractualPaymentsItemColumnKey = keyof typeof CONTRACTUAL_PAYMENTS.items;
export type ContractualPaymentsSubitemColumnKey = keyof typeof CONTRACTUAL_PAYMENTS.subitems;
export type ActualPaymentsColumnKey = keyof typeof ACTUAL_PAYMENTS.columns;

// ─── VAT calculation direction (the ONLY place to change it) ─────────────────────────────────────────────────
/**
 * Per board: which amount the user types (`inputColumn`) and in which direction the other one is derived.
 * - 'grossToNet': the input is the amount INCLUDING VAT; net = round(gross / (1 + VAT), 2).
 * - 'netToGross': the input is the amount BEFORE VAT; gross = round(net × (1 + VAT), 2).
 * Settlement, the PDF and every other amount consumer call `deriveVatAmounts` with this configuration, so
 * switching a board is: change `direction` and point `inputColumn` at the new input column. The monday Formula
 * columns that display the derived amount are display-only and are never queried.
 */
export type VatDirection = 'grossToNet' | 'netToGross';

export interface VatBoardConfig {
  direction: VatDirection;
  /** Column the user types the amount into. */
  inputColumn: string;
  /** VAT percentage column (0 is a valid rate; blank is missing; the cell may hold 0.18 or 18). */
  rateColumn: string;
}

export const VAT_BOARDS: { actual: VatBoardConfig; contractual: VatBoardConfig } = {
  actual: {
    direction: 'grossToNet',
    inputColumn: ACTUAL_PAYMENTS.columns.receiptAmount, // numeric_mm0tyhpc
    rateColumn: ACTUAL_PAYMENTS.columns.vatPercent, // numeric_mm2bnnc8
  },
  contractual: {
    direction: 'grossToNet',
    inputColumn: CONTRACTUAL_PAYMENTS.items.principalIncludingVat, // numeric_mm0tv8dx
    rateColumn: CONTRACTUAL_PAYMENTS.items.vatPercent, // numeric_mma1q64q
  },
};
