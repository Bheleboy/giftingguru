"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";

// Closure runs until this date (Johannesburg time). The notice stops showing from this date.
const CLOSURE_REOPENING_DATE = "2027-01-20";
const CONFIRM_LABEL = "I understand anything ordered now will only be attended to after 20 January 2027.";

const ACK_KEY = "gg-closure-ack";

function johannesburgDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-ZA", {
    timeZone: "Africa/Johannesburg",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function isClosureActive(now = new Date()) {
  return johannesburgDate(now) < CLOSURE_REOPENING_DATE;
}

function alreadyAcknowledgedToday() {
  try {
    return window.localStorage.getItem(ACK_KEY) === johannesburgDate();
  } catch {
    return false;
  }
}

function rememberAcknowledgementToday() {
  try {
    window.localStorage.setItem(ACK_KEY, johannesburgDate());
  } catch {
    // Storage blocked: the notice will simply show again next visit.
  }
}

const overlay = {
  position: "fixed",
  inset: 0,
  zIndex: 10000,
  background: "rgba(20, 20, 24, 0.55)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
};

const panel = {
  background: "#fff",
  color: "#26262a",
  maxWidth: 480,
  width: "100%",
  maxHeight: "calc(100dvh - 32px)",
  overflowY: "auto",
  borderRadius: 16,
  padding: 28,
  boxShadow: "0 20px 60px rgba(0, 0, 0, 0.25)",
};

export default function ClosureNotice() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  // Show once per day (Johannesburg date). Acknowledging stores today's date only.
  useEffect(() => {
    setOpen(isClosureActive() && !alreadyAcknowledgedToday());
  }, []);

  // Keep the store behind the notice unreachable by mouse, touch and keyboard until confirmed.
  useEffect(() => {
    const siteRoot = document.getElementById("site-root");
    if (siteRoot) siteRoot.inert = open;
  }, [open]);

  // Admin stays usable during the closure.
  if (!open || pathname?.startsWith("/admin")) return null;

  return (
    <div style={overlay} role="presentation">
      <div role="dialog" aria-modal="true" aria-labelledby="closure-title" style={panel}>
        <p style={{ margin: 0, fontSize: 11, letterSpacing: "0.18em", textTransform: "uppercase", color: "#6b6b73" }}>
          Festive season notice
        </p>
        <h2 id="closure-title" style={{ margin: "12px 0 14px", fontSize: 28, lineHeight: 1.15, fontWeight: 400 }}>
          We are closed until 20 January 2027
        </h2>
        <p style={{ margin: 0, fontSize: 15, lineHeight: 1.6, color: "#4a4a52" }}>
          Our team is off for the festive season. Anything ordered now will only be attended to after 20 January 2027. You can still add reminders for upcoming special occasions.
        </p>
        <label
          htmlFor="closure-confirmation"
          style={{ display: "flex", gap: 12, alignItems: "flex-start", margin: "22px 0", padding: 16, background: "#f4f4f6", borderRadius: 12, cursor: "pointer", fontSize: 14, lineHeight: 1.5 }}
        >
          <input
            id="closure-confirmation"
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            style={{ marginTop: 3, width: 18, height: 18, flexShrink: 0 }}
          />
          <span>{CONFIRM_LABEL}</span>
        </label>
        <button
          type="button"
          disabled={!confirmed}
          onClick={() => {
            rememberAcknowledgementToday();
            setOpen(false);
          }}
          style={{
            width: "100%",
            height: 46,
            border: 0,
            borderRadius: 999,
            background: confirmed ? "#252529" : "#9a9aa2",
            color: "#fff",
            fontSize: 15,
            cursor: confirmed ? "pointer" : "not-allowed",
          }}
        >
          Continue
        </button>
      </div>
    </div>
  );
}
