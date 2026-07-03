/**
 * normalise.ts
 *
 * Pure transformation functions — no network, no Redis.
 *
 * normaliseAppointments() — filters and shapes raw Cliniko appointments
 * normaliseIncome()       — sums GoCardless transactions as integer pence
 * getMondayISO()          — returns "YYYY-MM-DD" for Monday of the current week
 */

import type { NormalisedAppointment, NormalisedIncome, RawAppt, RawTxn } from "../types";

// ── Date helpers ───────────────────────────────────────────────────────────

/**
 * Returns the ISO date string (YYYY-MM-DD) for Monday of the current UTC week.
 * Monday = day index 1. If today is Monday, returns today.
 * If today is Sunday (index 0), looks back 6 days.
 */
export function getMondayISO(): string {
  const now = new Date();
  const dayOfWeek = now.getUTCDay(); // 0 = Sunday, 1 = Monday, …, 6 = Saturday
  const daysToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const monday = new Date(now);
  monday.setUTCDate(now.getUTCDate() - daysToMonday);
  return monday.toISOString().slice(0, 10); // "YYYY-MM-DD"
}

// ── Appointments ───────────────────────────────────────────────────────────

/**
 * Transforms raw Cliniko appointment objects into the minimal shape
 * the Today card needs.
 *
 * Filters:
 *   - Removes appointments with a cancellation_note (any truthy value)
 *   - Removes did_not_arrive appointments
 *
 * Sorts ascending by start time.
 */
export function normaliseAppointments(raw: RawAppt[]): NormalisedAppointment[] {
  return raw
    .filter((appt) => !appt.cancellation_note && !appt.did_not_arrive)
    .map((appt) => {
      const start = new Date(appt.starts_at);
      const end   = new Date(appt.ends_at);

      const hh       = String(start.getUTCHours()).padStart(2, "0");
      const mm       = String(start.getUTCMinutes()).padStart(2, "0");
      const time     = `${hh}:${mm}`;
      const duration = Math.round((end.getTime() - start.getTime()) / 60_000);

      return {
        time,
        duration,
        clientFirstName: appt.patient?.first_name ?? "Client",
        type:            appt.appointment_type?.name ?? "Session",
      };
    })
    .sort((a, b) => a.time.localeCompare(b.time));
}

// ── Income ─────────────────────────────────────────────────────────────────

/**
 * Sums GoCardless "booked" credit transactions for the current week,
 * returning a total in integer pence (to avoid floating-point drift).
 *
 * Rules:
 *   - Only transactions with status === "booked" are included
 *   - Negative amounts (debits) are excluded
 *   - Amount string is parsed as a decimal; converted to pence by × 100
 *   - Uses Math.round() on each amount to prevent float precision errors
 */
export function normaliseIncome(raw: RawTxn[]): NormalisedIncome {
  const weeklyTotal = raw
    .filter((txn) => txn.status === "booked")
    .reduce((sum, txn) => {
      const pounds = parseFloat(txn.transactionAmount.amount);
      if (pounds <= 0) return sum; // ignore debits
      return sum + Math.round(pounds * 100);
    }, 0);

  return {
    weeklyTotal,
    currency:  "GBP",
    weekStart: getMondayISO(),
  };
}
