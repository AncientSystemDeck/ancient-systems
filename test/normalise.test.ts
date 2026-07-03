/**
 * normalise.test.ts
 *
 * Verifies normaliseAppointments() and normaliseIncome() in lib/normalise.ts.
 * No Redis, no fetch — pure transformation logic.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { normaliseAppointments, normaliseIncome } from "../src/lib/normalise";

// ── Fix "today" so getMondayISO() is deterministic in tests ───────────────
// We pin the date to a Wednesday so Monday is two days prior.
const FIXED_DATE = new Date("2026-07-01T09:00:00Z"); // Wednesday
beforeAll(() => { vi.useFakeTimers(); vi.setSystemTime(FIXED_DATE); });
afterAll (() => { vi.useRealTimers(); });

// ── Appointment fixtures ──────────────────────────────────────────────────
const makeAppt = (overrides: Partial<Record<string, unknown>> = {}) => ({
  starts_at:        "2026-07-01T09:00:00Z",
  ends_at:          "2026-07-01T10:00:00Z",
  cancellation_note: null,
  did_not_arrive:   false,
  patient:          { first_name: "Sarah" },
  appointment_type: { name: "Shiatsu 60 min" },
  ...overrides,
});

// ── Transaction fixtures ──────────────────────────────────────────────────
const makeTxn = (amount: string, status = "booked") => ({
  transactionAmount: { amount, currency: "GBP" },
  status,
});

// ═══════════════════════════════════════════════════════════════════════════
describe("normaliseAppointments()", () => {
  it("maps raw fields to the expected output shape", () => {
    const result = normaliseAppointments([makeAppt()]);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      time:            "09:00",
      duration:        60,
      clientFirstName: "Sarah",
      type:            "Shiatsu 60 min",
    });
  });

  it("extracts HH:MM from the starts_at ISO timestamp", () => {
    const appt   = makeAppt({ starts_at: "2026-07-01T14:30:00Z" });
    const result = normaliseAppointments([appt]);
    expect(result[0].time).toBe("14:30");
  });

  it("calculates duration in minutes from starts_at / ends_at", () => {
    const appt = makeAppt({
      starts_at: "2026-07-01T09:00:00Z",
      ends_at:   "2026-07-01T10:30:00Z",
    });
    const result = normaliseAppointments([appt]);
    expect(result[0].duration).toBe(90);
  });

  it("filters out cancelled appointments", () => {
    const cancelled = makeAppt({ cancellation_note: "Client cancelled" });
    const result    = normaliseAppointments([cancelled]);
    expect(result).toHaveLength(0);
  });

  it("filters out did_not_arrive appointments", () => {
    const dna    = makeAppt({ did_not_arrive: true });
    const result = normaliseAppointments([dna]);
    expect(result).toHaveLength(0);
  });

  it("keeps appointments with no cancellation and no DNA", () => {
    const appts = [
      makeAppt(),
      makeAppt({ cancellation_note: "Cancelled" }),
      makeAppt({ did_not_arrive: true }),
      makeAppt({ patient: { first_name: "James" } }),
    ];
    const result = normaliseAppointments(appts);
    expect(result).toHaveLength(2);
  });

  it("sorts appointments by time ascending", () => {
    const appts = [
      makeAppt({ starts_at: "2026-07-01T14:00:00Z", ends_at: "2026-07-01T15:00:00Z" }),
      makeAppt({ starts_at: "2026-07-01T09:00:00Z", ends_at: "2026-07-01T10:00:00Z" }),
      makeAppt({ starts_at: "2026-07-01T11:00:00Z", ends_at: "2026-07-01T12:00:00Z" }),
    ];
    const result = normaliseAppointments(appts);
    expect(result.map(a => a.time)).toEqual(["09:00", "11:00", "14:00"]);
  });

  it("falls back to 'Client' when patient first_name is missing", () => {
    const appt   = makeAppt({ patient: null });
    const result = normaliseAppointments([appt]);
    expect(result[0].clientFirstName).toBe("Client");
  });

  it("falls back to 'Session' when appointment_type name is missing", () => {
    const appt   = makeAppt({ appointment_type: null });
    const result = normaliseAppointments([appt]);
    expect(result[0].type).toBe("Session");
  });

  it("returns an empty array for an empty input", () => {
    expect(normaliseAppointments([])).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("normaliseIncome()", () => {
  it("sums credit transactions as integer pence", () => {
    const txns = [
      makeTxn("60.00"),
      makeTxn("120.00"),
      makeTxn("80.50"),
    ];
    const result = normaliseIncome(txns);
    // 60 + 120 + 80.50 = 260.50 → 26050 pence
    expect(result.weeklyTotal).toBe(26050);
  });

  it("excludes debit (negative) transactions", () => {
    const txns = [
      makeTxn("100.00"),
      makeTxn("-20.00"), // debit — should not reduce the total
    ];
    const result = normaliseIncome(txns);
    expect(result.weeklyTotal).toBe(10000);
  });

  it("excludes pending transactions (status !== 'booked')", () => {
    const txns = [
      makeTxn("50.00", "booked"),
      makeTxn("50.00", "pending"), // not yet settled
    ];
    const result = normaliseIncome(txns);
    expect(result.weeklyTotal).toBe(5000);
  });

  it("returns 0 for an empty transaction list", () => {
    expect(normaliseIncome([]).weeklyTotal).toBe(0);
  });

  it("returns GBP as the currency", () => {
    const result = normaliseIncome([makeTxn("100.00")]);
    expect(result.currency).toBe("GBP");
  });

  it("sets weekStart to Monday of the current week (YYYY-MM-DD)", () => {
    // FIXED_DATE is 2026-07-01 (Wednesday) → Monday = 2026-06-29
    const result = normaliseIncome([]);
    expect(result.weekStart).toBe("2026-06-29");
  });

  it("handles floating-point amounts without precision errors", () => {
    // Classic JS float trap: 0.1 + 0.2 = 0.30000000000000004
    const txns = [makeTxn("0.10"), makeTxn("0.20")];
    const result = normaliseIncome(txns);
    expect(result.weeklyTotal).toBe(30); // 30p — not 30.000...004
  });
});
